import { randomUUID } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { githubFetch, invalidateMemo, memoize } from "@/lib/github/client";
import { connectionTarget, loadConfig } from "./config";
import { run } from "./exec";
import {
  MAX_RUNNERS_PER_VM,
  addRunnerScript,
  bootstrapScript,
  createInputErrors,
  groupRunners,
  labelErrors,
  nextRunnerName,
  nextRunnerNames,
  parseRunnerRelease,
  planRunnerCount,
  registrationUrl,
  removeRunnerScript,
  scopeFromRunnerUrl,
  type RemoveRunnerResult,
} from "./fleet-plan";
import { az, discover, forgetTarget, type Target } from "./nsg";
import { clearRunnerCache, getRunnerSnapshot, knownRunnerUrl, runRootScript } from "./ssh";
import type {
  CreateRunnerVmInput,
  GhRunnerInfo,
  RunnerFleet,
  RunnerOperation,
  RunnerOperationKind,
  RunnerSnapshot,
  RunnerVm,
  SetLabelsResult,
} from "./types";

const VM_TIMEOUT_MS = 20 * 60_000;
const ONLINE_TIMEOUT_MS = 20 * 60_000;
const ONLINE_POLL_MS = 15_000;
const FLEET_TTL_MS = 5_000;
const TEMPLATE_TTL_MS = 5 * 60_000;
/** A VM's public IP rarely changes; looked up again after an SSH failure or any create/kill. */
const HOST_TTL_MS = 5 * 60_000;
const MAX_OPERATIONS = 20;
/** VM sizes per region barely change. */
const SIZES_TTL_MS = 24 * 3600_000;
/** An added runner usually shows online in GitHub within 30 seconds of starting. */
const ADDED_ONLINE_TIMEOUT_MS = 3 * 60_000;
const ADDED_ONLINE_POLL_MS = 10_000;
/** Covers downloading the runner tarball (about 200 MB) and, on a VM without pm2, installing Node and pm2. */
const ADD_SCRIPT_TIMEOUT_MS = 15 * 60_000;
const REMOVE_SCRIPT_TIMEOUT_MS = 3 * 60_000;
const TAGS = ["managed-by=flightdeck", "role=github-runner"];

interface AzVm {
  id: string;
  name: string;
  location: string;
  zones?: string[] | null;
  timeCreated?: string | null;
  tags?: Record<string, string> | null;
  hardwareProfile: { vmSize: string };
  storageProfile: {
    imageReference?: { id?: string | null; publisher?: string; offer?: string; sku?: string } | null;
    osDisk: { diskSizeGB?: number | null; managedDisk?: { id?: string; storageAccountType?: string } | null };
    dataDisks?: { managedDisk?: { id?: string } | null }[] | null;
  };
  networkProfile: { networkInterfaces: { id: string }[] };
  securityProfile?: { securityType?: string; uefiSettings?: { secureBootEnabled?: boolean; vTpmEnabled?: boolean } | null } | null;
  osProfile?: { adminUsername?: string } | null;
  /** Only with `az vm list -d`. */
  powerState?: string | null;
  publicIps?: string | null;
}

interface AzNic {
  networkSecurityGroup?: { id: string } | null;
  ipConfigurations: { publicIPAddress?: { id: string } | null }[];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const now = () => new Date().toISOString();

// ─── Operations (background create / kill) ────────────────────────────────────

// Kept on globalThis so a dev-server hot reload doesn't orphan a VM that is still being built.
const store = globalThis as typeof globalThis & { __flightdeckRunnerOps?: RunnerOperation[] };
const operations = (store.__flightdeckRunnerOps ??= []);

export function listOperations(): RunnerOperation[] {
  return operations.slice().reverse();
}

function startOperation(
  kind: RunnerOperationKind,
  vm: string,
  summary: string,
  work: (log: (text: string) => void) => Promise<void>,
) {
  const busy = operations.find((o) => o.status === "running" && o.vm === vm);
  if (busy) throw new Error(`${vm} already has an operation in progress (${busy.summary}).`);
  const op: RunnerOperation = {
    id: randomUUID(),
    kind,
    vm,
    summary,
    status: "running",
    startedAt: now(),
    finishedAt: null,
    steps: [],
    error: null,
  };
  operations.push(op);
  operations.splice(0, Math.max(0, operations.length - MAX_OPERATIONS));
  const log = (text: string) => op.steps.push({ at: now(), text });
  void work(log)
    .then(
      () => {
        op.status = "succeeded";
      },
      (err: unknown) => {
        op.status = "failed";
        op.error = message(err);
      },
    )
    .finally(() => {
      op.finishedAt = now();
      invalidateMemo("runner-fleet");
    });
  return op;
}

// ─── Reading the fleet ────────────────────────────────────────────────────────

/** Saved/env scope, else the scope the configured runner reported over SSH. */
function currentScope(): string | null {
  return loadConfig().scope ?? scopeFromRunnerUrl(knownRunnerUrl());
}

async function context(): Promise<{ t: Target; vm: { name: string; resourceGroup: string }; runnerUser: string }> {
  const cfg = loadConfig();
  const t = await discover(connectionTarget(cfg).host);
  if (!t.vm) throw new Error("The runner host's public IP is not attached to an Azure VM, so there is no VM to copy or list.");
  return { t, vm: t.vm, runnerUser: cfg.user };
}

function templateVm(vm: { name: string; resourceGroup: string }): Promise<AzVm> {
  return memoize(`runner-template:${vm.resourceGroup}/${vm.name}`, TEMPLATE_TTL_MS, () =>
    az<AzVm>(["vm", "show", "-g", vm.resourceGroup, "-n", vm.name]),
  );
}

type ApiRunner = { id: number; name: string; status: string; busy: boolean; labels: { name: string; type: string }[] };

async function githubRunners(scope: string): Promise<GhRunnerInfo[]> {
  const all: ApiRunner[] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await githubFetch<{ total_count: number; runners: ApiRunner[] }>(`/${scope}/actions/runners?per_page=100&page=${page}`);
    all.push(...res.runners);
    if (res.runners.length < 100 || all.length >= res.total_count) break;
  }
  return all.map((r) => ({
    id: r.id,
    name: r.name,
    status: r.status === "online" ? "online" : "offline",
    busy: r.busy,
    labels: r.labels.filter((l) => l.type === "custom").map((l) => l.name),
  }));
}

/** vCPUs and memory of each VM size in a region. `az vm list-skus` has the same numbers but takes about 80s. */
function sizesIn(location: string): Promise<Map<string, { vcpus: number; memoryGb: number }>> {
  return memoize(`runner-sizes:${location}`, SIZES_TTL_MS, async () => {
    const sizes = await az<{ name: string; numberOfCores: number; memoryInMB: number }[]>(["vm", "list-sizes", "--location", location]);
    return new Map(sizes.map((z) => [z.name.toLowerCase(), { vcpus: z.numberOfCores, memoryGb: Math.round(z.memoryInMB / 1024) }]));
  });
}

function archOf(vm: AzVm): "x64" | "arm64" {
  return /arm64/i.test(vm.storageProfile.imageReference?.sku ?? "") ? "arm64" : "x64";
}

function imageOf(vm: AzVm): string | null {
  const ref = vm.storageProfile.imageReference;
  if (ref?.id) return ref.id;
  return ref?.publisher && ref.offer && ref.sku ? `${ref.publisher}:${ref.offer}:${ref.sku}:latest` : null;
}

async function buildFleet(): Promise<Omit<RunnerFleet, "operations">> {
  const { t, vm } = await context();
  const scope = currentScope();
  const [template, vms, gh] = await Promise.all([
    templateVm(vm),
    az<AzVm[]>(["vm", "list", "-g", vm.resourceGroup, "-d"]),
    scope
      ? githubRunners(scope).then(
          (runners) => ({ runners, error: null }),
          (err: unknown) => ({ runners: [] as GhRunnerInfo[], error: message(err) }),
        )
      : Promise.resolve({
          runners: [] as GhRunnerInfo[],
          error: "GitHub scope unknown. Set it in Settings → Runner VM (for example enterprises/<slug>).",
        }),
  ]);
  const byName = new Map(gh.runners.map((r) => [r.name.toLowerCase(), r]));
  const { byVm, orphans } = groupRunners(vms, gh.runners);
  const sizes = new Map(
    await Promise.all(
      [...new Set(vms.map((v) => v.location))].map(async (loc) => [loc, await sizesIn(loc).catch(() => null)] as const),
    ),
  );
  const rows: RunnerVm[] = vms
    .map((v) => ({
      id: v.id,
      name: v.name,
      location: v.location,
      zone: v.zones?.[0] ?? null,
      size: v.hardwareProfile.vmSize,
      powerState: v.powerState ?? null,
      publicIp: v.publicIps?.split(",")[0]?.trim() || null,
      createdAt: v.timeCreated ?? null,
      createdByFlightdeck: v.tags?.["managed-by"] === "flightdeck",
      isConfigured: v.name.toLowerCase() === vm.name.toLowerCase(),
      runners: byVm.get(v.name.toLowerCase()) ?? [],
      capacity: sizes.get(v.location)?.get(v.hardwareProfile.vmSize.toLowerCase()) ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const taken = [...rows.map((r) => r.name), ...gh.runners.map((r) => r.name)];
  return {
    resourceGroup: vm.resourceGroup,
    scope,
    githubError: gh.error,
    template: {
      name: template.name,
      size: template.hardwareProfile.vmSize,
      location: template.location,
      zone: template.zones?.[0] ?? null,
      image: imageOf(template) ?? "unknown image",
      diskGb: template.storageProfile.osDisk.diskSizeGB ?? null,
      sshNsg: t.nicNsgId?.split("/").at(-1) ?? null,
    },
    vms: rows,
    orphans,
    defaults: {
      name: nextRunnerName(template.name, taken),
      size: template.hardwareProfile.vmSize,
      labels: byName.get(template.name.toLowerCase())?.labels ?? [],
    },
  };
}

export async function getFleet(): Promise<RunnerFleet> {
  return { ...(await memoize("runner-fleet", FLEET_TTL_MS, buildFleet)), operations: listOperations() };
}

const hostKey = (name: string) => `runner-fleet-host:${name.toLowerCase()}`;

/** A fleet VM's public IP, looked up in Azure; the browser never sends a host. */
function vmHost(name: string): Promise<string> {
  // The "runner-fleet" prefix means every operation drops this lookup too.
  return memoize(hostKey(name), HOST_TTL_MS, async () => {
    const fleet = await getFleet();
    const vm = fleet.vms.find((v) => v.name.toLowerCase() === name.toLowerCase());
    if (!vm) throw new Error(`No VM named ${name} in ${fleet.resourceGroup}.`);
    if (!vm.publicIp) {
      const state = vm.powerState ? ` (${vm.powerState.replace(/^VM /, "")})` : "";
      throw new Error(`${vm.name} has no public IP${state}, so Flightdeck cannot reach it over SSH.`);
    }
    return vm.publicIp;
  });
}

/** Status and jobs of a fleet VM, by name. */
export async function getVmSnapshot(name: string): Promise<RunnerSnapshot> {
  const host = await vmHost(name);
  try {
    return await getRunnerSnapshot(host);
  } catch (err) {
    invalidateMemo(hostKey(name));
    throw err;
  }
}

// ─── Create ───────────────────────────────────────────────────────────────────

async function deleteIfExists(id: string): Promise<boolean> {
  try {
    await az(["resource", "delete", "--ids", id], VM_TIMEOUT_MS);
    return true;
  } catch (err) {
    if (/ResourceNotFound|NotFound|could not be found|was not found/i.test(message(err))) return false;
    throw err;
  }
}

async function waitForRunner(scope: string, name: string): Promise<void> {
  const deadline = Date.now() + ONLINE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ONLINE_POLL_MS));
    const runner = (await githubRunners(scope).catch(() => [])).find((r) => r.name.toLowerCase() === name);
    if (runner?.status === "online") return;
  }
  throw new Error(
    `${name} did not come online within ${ONLINE_TIMEOUT_MS / 60_000} minutes. The VM exists; allow your IP, SSH in and read /var/log/flightdeck-runner-bootstrap.log.`,
  );
}

interface ProvisionPlan {
  input: CreateRunnerVmInput;
  scope: string;
  resourceGroup: string;
  subnetId: string;
  /** The template NIC's NSG, shared so one SSH allowlist covers every runner; null = the subnet's NSG governs. */
  nsgId: string | null;
  template: AzVm;
  image: string;
  runnerUser: string;
}

async function provision(p: ProvisionPlan, log: (text: string) => void): Promise<void> {
  const { input, scope, resourceGroup: rg, template } = p;
  const arch = /arm64/i.test(template.storageProfile.imageReference?.sku ?? "") ? "arm64" : "x64";

  log("Looking up the latest GitHub Actions runner release");
  const release = parseRunnerRelease(await githubFetch("/repos/actions/runner/releases/latest"), arch);
  log(`Requesting a one-hour registration token for ${scope}`);
  const { token } = await githubFetch<{ token: string }>(`/${scope}/actions/runners/registration-token`, { method: "POST" });

  const dir = mkdtempSync(path.join(tmpdir(), "flightdeck-newvm-"));
  const ip = `${input.name}-ip`;
  const nsgName = p.nsgId?.split("/").at(-1) ?? null;
  try {
    const customData = path.join(dir, "bootstrap.sh");
    writeFileSync(
      customData,
      bootstrapScript({ user: p.runnerUser, release, registrationUrl: registrationUrl(scope), token, name: input.name, labels: input.labels }),
      { mode: 0o600 },
    );
    // Azure insists on an admin SSH key. Sign-in goes through Entra ID, so this key is thrown away.
    const key = path.join(dir, "admin_key");
    await run("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-C", `${input.name}-unused-admin-key`, "-f", key], 30_000);

    log(
      nsgName
        ? `Sharing network security group ${nsgName} with ${template.name}, so the SSH access allowlist covers this VM too`
        : `${template.name}'s NIC has no network security group; the subnet's NSG controls SSH for this VM too`,
    );

    const sec = template.securityProfile;
    const disk = template.storageProfile.osDisk;
    log(`Creating VM ${input.name} (${input.size}, ${p.image}); this takes a few minutes`);
    let vmId: string;
    try {
      vmId = (
        await az<{ id: string }>(
          [
            "vm", "create", "-g", rg, "-n", input.name, "--location", template.location,
            ...(template.zones?.[0] ? ["--zone", template.zones[0]] : []),
            "--size", input.size,
            "--image", p.image,
            "--admin-username", template.osProfile?.adminUsername ?? "azureuser",
            "--authentication-type", "ssh",
            "--ssh-key-values", `${key}.pub`,
            "--subnet", p.subnetId,
            // An existing NSG by ID is attached as is; "" means no NIC NSG.
            "--nsg", p.nsgId ?? "",
            "--public-ip-address", ip,
            "--public-ip-sku", "Standard",
            ...(sec?.securityType === "TrustedLaunch"
              ? [
                  "--security-type", "TrustedLaunch",
                  "--enable-secure-boot", String(Boolean(sec.uefiSettings?.secureBootEnabled)),
                  "--enable-vtpm", String(Boolean(sec.uefiSettings?.vTpmEnabled)),
                ]
              : []),
            ...(disk.managedDisk?.storageAccountType ? ["--storage-sku", disk.managedDisk.storageAccountType] : []),
            ...(disk.diskSizeGB ? ["--os-disk-size-gb", String(disk.diskSizeGB)] : []),
            "--os-disk-delete-option", "Delete",
            "--nic-delete-option", "Delete",
            "--assign-identity", "[system]",
            "--custom-data", customData,
            "--tags", ...TAGS,
          ],
          VM_TIMEOUT_MS,
        )
      ).id;
    } catch (err) {
      // Never the shared NSG: other runners use it.
      log("VM creation failed; removing the network interface and public IP created for it");
      const base = `/subscriptions/${p.subnetId.split("/")[2]}/resourceGroups/${rg}/providers/Microsoft.Network`;
      for (const id of [`${base}/networkInterfaces/${input.name}VMNic`, `${base}/publicIPAddresses/${ip}`]) {
        await deleteIfExists(id).catch(() => false);
      }
      throw err;
    }

    log("Enabling Entra ID SSH login (AADSSHLoginForLinux)");
    await az(
      ["vm", "extension", "set", "-g", rg, "--vm-name", input.name, "--publisher", "Microsoft.Azure.ActiveDirectory", "--name", "AADSSHLoginForLinux"],
      VM_TIMEOUT_MS,
    );

    log("Granting you Virtual Machine Administrator Login on the new VM");
    try {
      const me = await az<string>(["ad", "signed-in-user", "show", "--query", "id"]);
      await az([
        "role", "assignment", "create", "--assignee-object-id", me, "--assignee-principal-type", "User",
        "--role", "Virtual Machine Administrator Login", "--scope", vmId,
      ]);
    } catch (err) {
      log(`Could not assign the role (${message(err)}). Assign it yourself before using az ssh on this VM.`);
    }

    log("Waiting for the runner to come online. First boot installs Docker and the runner, usually 3 to 6 minutes");
    await waitForRunner(scope, input.name);
    log(`${input.name} is online in GitHub`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Validates, then builds the VM in the background. Returns the operation to watch. */
export async function createRunnerVm(input: CreateRunnerVmInput): Promise<RunnerOperation> {
  invalidateMemo("runner-fleet");
  const fleet = await getFleet();
  if (!fleet.scope || fleet.githubError) throw new Error(fleet.githubError ?? "GitHub scope unknown.");
  const errors = createInputErrors(input, [...fleet.vms.map((v) => v.name), ...fleet.orphans.map((r) => r.name)]);
  if (errors.length) throw new Error(errors.join(" "));

  const { t, vm, runnerUser } = await context();
  const template = await templateVm(vm);
  const image = imageOf(template);
  if (!image) throw new Error(`Cannot tell which image ${template.name} was built from, so it cannot be copied.`);
  if (!t.subnetId) throw new Error(`Cannot find ${template.name}'s subnet.`);
  const plan: ProvisionPlan = {
    input,
    scope: fleet.scope,
    resourceGroup: vm.resourceGroup,
    subnetId: t.subnetId,
    nsgId: t.nicNsgId,
    template,
    image,
    runnerUser,
  };
  return startOperation("create", input.name, `Create ${input.name}`, (log) => provision(plan, log));
}

// ─── Kill ─────────────────────────────────────────────────────────────────────

async function destroy(row: RunnerVm, scope: string | null, log: (text: string) => void): Promise<void> {
  if (!scope) log("GitHub scope unknown, so any runner registration for this VM was left in place.");
  else if (!row.runners.length) log("No GitHub runner registered for this VM.");
  for (const runner of scope ? row.runners : []) {
    log(`Removing runner ${runner.name} from GitHub`);
    await githubFetch(`/${scope}/actions/runners/${runner.id}`, { method: "DELETE" });
  }

  const vm = await az<AzVm>(["vm", "show", "--ids", row.id]);
  const nics = await Promise.all(vm.networkProfile.networkInterfaces.map((n) => az<AzNic>(["network", "nic", "show", "--ids", n.id])));
  const nicIds = vm.networkProfile.networkInterfaces.map((n) => n.id);
  const ipIds = nics.flatMap((n) => n.ipConfigurations.flatMap((c) => (c.publicIPAddress ? [c.publicIPAddress.id] : [])));
  const nsgIds = [...new Set(nics.flatMap((n) => (n.networkSecurityGroup ? [n.networkSecurityGroup.id] : [])))];
  const diskIds = [vm.storageProfile.osDisk.managedDisk?.id, ...(vm.storageProfile.dataDisks ?? []).map((d) => d.managedDisk?.id)].filter(
    (id): id is string => Boolean(id),
  );
  const leaf = (id: string) => id.split("/").at(-1);

  log(`Deleting VM ${row.name}`);
  await az(["vm", "delete", "--ids", row.id, "--yes"], VM_TIMEOUT_MS);
  // NICs before their public IPs and NSGs; each step skips what Azure already removed with the VM.
  for (const ids of [nicIds, ipIds, diskIds]) {
    for (const id of ids) if (await deleteIfExists(id)) log(`Deleted ${leaf(id)}`);
  }
  for (const id of nsgIds) {
    const users = await az<{ nics: number; subnets: number } | null>([
      "network", "nsg", "show", "--ids", id, "--query", "{nics: length(networkInterfaces || `[]`), subnets: length(subnets || `[]`)}",
    ]).catch(() => null);
    if (users && users.nics + users.subnets === 0 && (await deleteIfExists(id))) log(`Deleted ${leaf(id)}`);
    else if (users) log(`Kept ${leaf(id)}: still attached to other resources`);
  }

  if (row.isConfigured) {
    forgetTarget();
    clearRunnerCache();
    log("This was the VM the Runner page reads. Point Settings → Runner VM at another VM.");
  }
}

/** Deregisters and deletes a VM with its NIC, public IP, disks and (unused) NSG, in the background. */
export async function killRunnerVm(name: string, confirm: string): Promise<RunnerOperation> {
  if (confirm !== name) throw new Error("Type the VM name exactly to confirm.");
  invalidateMemo("runner-fleet");
  const fleet = await getFleet();
  const row = fleet.vms.find((v) => v.name === name);
  if (!row) throw new Error(`No VM named ${name} in ${fleet.resourceGroup}.`);
  const busy = row.runners.filter((r) => r.busy);
  if (busy.length) {
    throw new Error(`${busy.map((r) => r.name).join(", ")} on ${name} ${busy.length === 1 ? "is" : "are"} running a job. Wait for it to finish, then kill the VM.`);
  }
  return startOperation("kill", name, `Kill ${name}`, (log) => destroy(row, fleet.scope, log));
}

/** Removes a GitHub registration that has no VM behind it. */
export async function removeRegistration(runnerId: number): Promise<void> {
  invalidateMemo("runner-fleet");
  const fleet = await getFleet();
  const runner = fleet.orphans.find((r) => r.id === runnerId);
  if (!fleet.scope || !runner) throw new Error("Only registrations without a VM can be removed here. Kill the VM instead.");
  if (runner.busy) throw new Error(`${runner.name} is running a job.`);
  await githubFetch(`/${fleet.scope}/actions/runners/${runnerId}`, { method: "DELETE" });
  invalidateMemo("runner-fleet");
}

// ─── Runners on a VM ──────────────────────────────────────────────────────────

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** A fresh fleet plus the VM, checked to be one Flightdeck can reach and register runners for. */
async function vmForChange(name: string): Promise<{ fleet: RunnerFleet; row: RunnerVm; scope: string }> {
  invalidateMemo("runner-fleet");
  const fleet = await getFleet();
  if (!fleet.scope || fleet.githubError) throw new Error(fleet.githubError ?? "GitHub scope unknown.");
  const row = fleet.vms.find((v) => v.name === name);
  if (!row) throw new Error(`No VM named ${name} in ${fleet.resourceGroup}.`);
  if (row.powerState && row.powerState !== "VM running") throw new Error(`${name} is ${row.powerState.replace(/^VM /, "")}. Start it first.`);
  if (!row.publicIp) throw new Error(`${name} has no public IP, so Flightdeck cannot reach it over SSH.`);
  return { fleet, row, scope: fleet.scope };
}

async function waitForAdded(scope: string, name: string, user: string): Promise<void> {
  const deadline = Date.now() + ADDED_ONLINE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, ADDED_ONLINE_POLL_MS));
    const runner = (await githubRunners(scope).catch(() => [])).find((r) => r.name.toLowerCase() === name.toLowerCase());
    if (runner?.status === "online") return;
  }
  throw new Error(
    `${name} did not come online within ${ADDED_ONLINE_TIMEOUT_MS / 60_000} minutes. SSH in and read /home/${user}/runners/${name}/_diag and \`pm2 logs ${name}\`.`,
  );
}

function startAdd(fleet: RunnerFleet, row: RunnerVm, scope: string, count: number, labels: string[]): RunnerOperation {
  if (!Number.isInteger(count) || count < 1) throw new Error("Add at least one runner.");
  if (row.runners.length + count > MAX_RUNNERS_PER_VM) {
    throw new Error(`${row.name} has ${plural(row.runners.length, "runner")}; at most ${MAX_RUNNERS_PER_VM} per VM.`);
  }
  const errors = labelErrors(labels);
  if (errors.length) throw new Error(errors.join(" "));
  const taken = [...fleet.vms.flatMap((v) => [v.name, ...v.runners.map((r) => r.name)]), ...fleet.orphans.map((r) => r.name)];
  const names = nextRunnerNames(row.name, count, taken);
  const user = loadConfig().user;

  return startOperation("add-runners", row.name, `Add ${plural(count, "runner")} to ${row.name}`, async (log) => {
    const host = await vmHost(row.name);
    const arch = archOf(await az<AzVm>(["vm", "show", "--ids", row.id]));
    log("Looking up the latest GitHub Actions runner release");
    const release = parseRunnerRelease(await githubFetch("/repos/actions/runner/releases/latest"), arch);
    for (const [i, name] of names.entries()) {
      log(`Installing ${name} (${i + 1} of ${names.length}) under pm2${labels.length ? ` with labels ${labels.join(", ")}` : ""}`);
      const { token } = await githubFetch<{ token: string }>(`/${scope}/actions/runners/registration-token`, { method: "POST" });
      await runRootScript(
        host,
        "bash",
        addRunnerScript({ user, name, release, arch, registrationUrl: registrationUrl(scope), token, labels }),
        ADD_SCRIPT_TIMEOUT_MS,
      );
      log(`Waiting for ${name} to come online in GitHub`);
      await waitForAdded(scope, name, user);
      log(`${name} is online`);
      invalidateMemo("runner-fleet");
    }
  });
}

function startRemove(row: RunnerVm, scope: string, runners: GhRunnerInfo[]): RunnerOperation {
  if (!runners.length) throw new Error("Pick at least one runner to remove.");
  const busy = runners.filter((r) => r.busy);
  if (busy.length) throw new Error(`${busy.map((r) => r.name).join(", ")} ${busy.length === 1 ? "is" : "are"} running a job.`);
  const user = loadConfig().user;
  const summary =
    runners.length === 1 ? `Remove ${runners[0].name} from ${row.name}` : `Remove ${plural(runners.length, "runner")} from ${row.name}`;

  return startOperation("remove-runners", row.name, summary, async (log) => {
    const host = await vmHost(row.name);
    const skipped: string[] = [];
    for (const runner of runners) {
      log(`Removing ${runner.name}`);
      const out = await runRootScript(host, "python3", removeRunnerScript({ user, name: runner.name }), REMOVE_SCRIPT_TIMEOUT_MS);
      const result = JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as RemoveRunnerResult;
      if (result.result === "busy") {
        log(`Skipped ${runner.name}: it picked up a job`);
        skipped.push(runner.name);
        continue;
      }
      if (result.result === "not-found") log(`No folder for ${runner.name} on ${row.name}; removing only its GitHub registration`);
      for (const step of result.steps ?? []) log(step);
      await githubFetch(`/${scope}/actions/runners/${runner.id}`, { method: "DELETE" });
      log(`Removed ${runner.name} from GitHub`);
      invalidateMemo("runner-fleet");
    }
    if (skipped.length) throw new Error(`Not removed because a job started on ${skipped.length === 1 ? "it" : "them"}: ${skipped.join(", ")}. Try again when idle.`);
  });
}

/** Adds `count` runners to a VM in the background, each in `~/runners/<name>` under pm2. */
export async function addRunners(vm: string, count: number, labels: string[]): Promise<RunnerOperation> {
  const { fleet, row, scope } = await vmForChange(vm);
  return startAdd(fleet, row, scope, count, labels);
}

/** Stops and deletes the given runners on a VM, then their GitHub registrations, in the background. */
export async function removeRunners(vm: string, runnerIds: number[]): Promise<RunnerOperation> {
  const { row, scope } = await vmForChange(vm);
  const ids = new Set(runnerIds);
  const runners = row.runners.filter((r) => ids.has(r.id));
  if (runners.length !== ids.size) throw new Error(`Some of those runners are not on ${vm}. Refresh and try again.`);
  return startRemove(row, scope, runners);
}

/** Adds or removes runners until the VM has `count`; removes offline, then idle runners, highest number first. */
export async function setRunnerCount(vm: string, count: number, labels: string[]): Promise<RunnerOperation> {
  const { fleet, row, scope } = await vmForChange(vm);
  const plan = planRunnerCount(row.name, row.runners, count);
  if (plan.kind === "error") throw new Error(plan.error);
  if (plan.kind === "none") throw new Error(`${vm} already has ${plural(count, "runner")}.`);
  return plan.kind === "add" ? startAdd(fleet, row, scope, plan.count, labels) : startRemove(row, scope, plan.runners);
}

/** Replaces the custom labels of each runner (GitHub API only; nothing changes on the VM). */
export async function setRunnerLabels(runnerIds: number[], labels: string[]): Promise<SetLabelsResult> {
  const errors = labelErrors(labels);
  if (errors.length) throw new Error(errors.join(" "));
  invalidateMemo("runner-fleet");
  const fleet = await getFleet();
  if (!fleet.scope || fleet.githubError) throw new Error(fleet.githubError ?? "GitHub scope unknown.");
  const known = new Map(fleet.vms.flatMap((v) => v.runners).map((r) => [r.id, r]));
  const runners = [...new Set(runnerIds)].map((id) => known.get(id));
  if (!runners.length || runners.some((r) => !r)) throw new Error("Only runners on a fleet VM can be relabelled here. Refresh and try again.");
  const failed: SetLabelsResult["failed"] = [];
  for (const r of runners as GhRunnerInfo[]) {
    try {
      await githubFetch(`/${fleet.scope}/actions/runners/${r.id}/labels`, { method: "PUT", body: { labels } });
    } catch (err) {
      failed.push({ runnerId: r.id, name: r.name, error: message(err) });
    }
  }
  invalidateMemo("runner-fleet");
  return { failed };
}
