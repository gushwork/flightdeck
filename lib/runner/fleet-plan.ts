/**
 * Pure helpers for creating and killing runner VMs: validation, naming, GitHub scope URLs,
 * runner release parsing and the first-boot script. Client-safe; `az`/GitHub calls live in `fleet.ts`.
 */
import type { CreateRunnerVmInput, GhRunnerInfo } from "./types";

/** Azure Linux VM names double as hostnames and runner names: lowercase letters, digits, dashes. */
export const VM_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const VM_SIZE_RE = /^Standard_[A-Za-z0-9_]{2,40}$/;
export const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const SCOPE_RE = /^(enterprises\/[A-Za-z0-9-]+|orgs\/[A-Za-z0-9-]+|repos\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+)$/;
const MAX_LABELS = 20;
/** Runners on one VM. Each one takes one job at a time and shares the VM's CPU, memory, disk and Docker. */
export const MAX_RUNNERS_PER_VM = 20;

/** GitHub-hosted runner labels. A self-hosted runner carrying one can take jobs meant for GitHub's machines. */
const HOSTED_LABEL_RE = /^(ubuntu|windows|macos)-(latest|\d+(\.\d+)?)(-(arm|arm64|large|xlarge|xl))?$|^ubuntu-slim$/i;

export function scopeError(scope: string | undefined): string | null {
  if (scope === undefined || SCOPE_RE.test(scope)) return null;
  return "Scope must look like enterprises/<slug>, orgs/<org> or repos/<owner>/<repo>.";
}

/** Runner `.runner` URL (`https://github.com/enterprises/x`, `/org`, `/owner/repo`) → API scope. */
export function scopeFromRunnerUrl(url: string | null | undefined): string | null {
  const m = url ? /^https:\/\/github\.com\/([^?#]+?)\/?$/.exec(url.trim()) : null;
  if (!m) return null;
  const parts = m[1].split("/");
  const scope =
    parts[0] === "enterprises" && parts.length === 2
      ? `enterprises/${parts[1]}`
      : parts.length === 1
        ? `orgs/${parts[0]}`
        : parts.length === 2
          ? `repos/${parts[0]}/${parts[1]}`
          : null;
  return scope && SCOPE_RE.test(scope) ? scope : null;
}

/** API scope → the URL `config.sh --url` expects. */
export function registrationUrl(scope: string): string {
  const [kind, ...rest] = scope.split("/");
  return kind === "enterprises" ? `https://github.com/${scope}` : `https://github.com/${rest.join("/")}`;
}

export function parseLabels(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((l) => l.trim()).filter(Boolean))];
}

export function hostedLabels(labels: string[]): string[] {
  return labels.filter((l) => HOSTED_LABEL_RE.test(l));
}

/** Next free name after the template's numeric suffix: github-runner-001 → github-runner-002. */
export function nextRunnerName(template: string, taken: string[]): string {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  const m = /^(.*?)(\d+)$/.exec(template);
  const prefix = m ? m[1] : `${template}-`;
  const width = m ? m[2].length : 1;
  let n = Math.max(
    m ? Number(m[2]) : 1,
    ...[...used].map((name) => (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)) ? Number(name.slice(prefix.length)) : 0)),
  );
  let name: string;
  do {
    n += 1;
    name = `${prefix}${String(n).padStart(width, "0")}`;
  } while (used.has(name));
  return name;
}

/** Problems with a create request; empty when it can go ahead. */
export function createInputErrors(input: CreateRunnerVmInput, taken: string[]): string[] {
  const errors: string[] = [];
  if (!VM_NAME_RE.test(input.name)) errors.push("Name: lowercase letters, digits and dashes, up to 64 characters.");
  if (taken.some((n) => n.toLowerCase() === input.name)) errors.push(`A VM or runner named ${input.name} already exists.`);
  if (!VM_SIZE_RE.test(input.size)) errors.push("Size must be an Azure size such as Standard_D4ads_v7.");
  return [...errors, ...labelErrors(input.labels)];
}

/** Problems with a set of custom labels; empty when GitHub and config.sh can take them. */
export function labelErrors(labels: string[]): string[] {
  const errors: string[] = [];
  if (labels.length > MAX_LABELS) errors.push(`At most ${MAX_LABELS} labels.`);
  const bad = labels.filter((l) => !LABEL_RE.test(l));
  if (bad.length) errors.push(`Invalid labels: ${bad.join(", ")} (letters, digits, dots, dashes, underscores).`);
  return errors;
}

export interface RunnerRelease {
  version: string;
  url: string;
  sha256: string;
}

/** Latest `actions/runner` release → tarball URL and its published SHA-256 for this architecture. */
export function parseRunnerRelease(
  release: { tag_name?: string; body?: string | null; assets?: { name: string; browser_download_url: string }[] },
  arch: "x64" | "arm64",
): RunnerRelease {
  const version = (release.tag_name ?? "").replace(/^v/, "");
  const asset = release.assets?.find((a) => a.name === `actions-runner-linux-${arch}-${version}.tar.gz`);
  const sha = new RegExp(`<!-- BEGIN SHA linux-${arch} -->([0-9a-f]{64})<!-- END SHA linux-${arch} -->`).exec(release.body ?? "");
  if (!version || !asset || !sha) throw new Error(`Could not find the linux-${arch} runner tarball and checksum in the latest actions/runner release.`);
  return { version, url: asset.browser_download_url, sha256: sha[1] };
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Shell lines that run the runner in `$dir` under pm2 as `$user` (home `$home`): pm2 restarts it when it
 * crashes, and pm2's systemd unit (`pm2 startup`) brings it back after a reboot. Installs Node and pm2 from
 * apt/npm when the VM has no pm2 yet. Runs as root.
 */
function pm2Lines(name: string): string[] {
  return [
    "if ! command -v pm2 >/dev/null 2>&1; then",
    "  apt-get -o DPkg::Lock::Timeout=300 update -y",
    "  apt-get -o DPkg::Lock::Timeout=300 install -y nodejs npm",
    "  npm install -g pm2",
    "fi",
    'pm2="$(command -v pm2)"',
    `sudo -u "$user" -H "$pm2" start "$dir/run.sh" --name ${shq(name)} --cwd "$dir" --kill-timeout 30000 --time`,
    'sudo -u "$user" -H "$pm2" save',
    'systemctl is-enabled --quiet "pm2-$user" 2>/dev/null || "$pm2" startup systemd -u "$user" --hp "$home"',
  ];
}

export interface BootstrapParams {
  user: string;
  release: RunnerRelease;
  registrationUrl: string;
  /** Registration token: single-use for config.sh, expires one hour after it is minted. */
  token: string;
  name: string;
  labels: string[];
}

/**
 * First-boot script (cloud-init user data, runs once as root): Docker (Dependabot jobs need it),
 * the runner checked against its published SHA-256, registration, and pm2 to keep it running.
 */
export function bootstrapScript(p: BootstrapParams): string {
  const home = `/home/${p.user}`;
  const dir = `${home}/actions-runner`;
  const config = [
    "./config.sh --unattended --replace",
    `--url ${shq(p.registrationUrl)}`,
    `--token ${shq(p.token)}`,
    `--name ${shq(p.name)}`,
    ...(p.labels.length ? [`--labels ${shq(p.labels.join(","))}`] : []),
  ].join(" ");
  return `#!/bin/bash
# Written by Flightdeck. Runs once on first boot; output goes to /var/log/flightdeck-runner-bootstrap.log.
set -euo pipefail
exec >>/var/log/flightdeck-runner-bootstrap.log 2>&1
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y docker.io git jq curl unzip build-essential nodejs npm
systemctl enable --now docker
npm install -g pm2
user=${shq(p.user)}
home=${shq(home)}
dir=${shq(dir)}
id -u "$user" >/dev/null 2>&1 || useradd -m -s /bin/bash "$user"
usermod -aG docker "$user"
install -d -o "$user" -g "$user" "$dir"
cd "$dir"
curl -fsSL -o runner.tar.gz ${shq(p.release.url)}
echo ${shq(`${p.release.sha256}  runner.tar.gz`)} | sha256sum -c -
tar xzf runner.tar.gz
rm runner.tar.gz
./bin/installdependencies.sh
chown -R "$user:$user" "$dir"
sudo -u "$user" -H ${config}
${pm2Lines(p.name).join("\n")}
`;
}

// ─── Several runners per VM ───────────────────────────────────────────────────

/**
 * Position of a runner on its VM: 1 for the runner named like the VM, n for `<vm>-n`, null when the
 * name does not belong to that VM.
 */
export function runnerNumber(vm: string, runner: string): number | null {
  const v = vm.toLowerCase();
  const r = runner.toLowerCase();
  if (r === v) return 1;
  const m = r.startsWith(`${v}-`) ? /^(\d+)$/.exec(r.slice(v.length + 1)) : null;
  return m ? Number(m[1]) : null;
}

/** The VM a runner runs on, by name: an exact match first, otherwise the longest VM name it extends with `-<n>`. */
export function vmOfRunner(runner: string, vmNames: string[]): string | null {
  const exact = vmNames.find((v) => v.toLowerCase() === runner.toLowerCase());
  if (exact) return exact;
  const matches = vmNames.filter((v) => runnerNumber(v, runner) !== null);
  return matches.sort((a, b) => b.length - a.length)[0] ?? null;
}

/** GitHub runners grouped under their VM (key: lowercase VM name, runners in number order) and those with no VM. */
export function groupRunners(
  vms: { name: string }[],
  runners: GhRunnerInfo[],
): { byVm: Map<string, GhRunnerInfo[]>; orphans: GhRunnerInfo[] } {
  const names = vms.map((v) => v.name);
  const byVm = new Map<string, GhRunnerInfo[]>(names.map((n) => [n.toLowerCase(), []]));
  const orphans: GhRunnerInfo[] = [];
  for (const r of runners) {
    const vm = vmOfRunner(r.name, names);
    if (vm) byVm.get(vm.toLowerCase())!.push(r);
    else orphans.push(r);
  }
  for (const [vm, list] of byVm) list.sort((a, b) => (runnerNumber(vm, a.name) ?? 0) - (runnerNumber(vm, b.name) ?? 0));
  return { byVm, orphans };
}

/** Runner registrations with no VM behind them (leftovers from deleted machines). */
export function orphanRunners(vms: { name: string }[], runners: GhRunnerInfo[]): GhRunnerInfo[] {
  return groupRunners(vms, runners).orphans;
}

/** Names for `count` new runners on a VM: the lowest free `<vm>-n` (n ≥ 2) not taken by any VM or runner. */
export function nextRunnerNames(vm: string, count: number, taken: string[]): string[] {
  const used = new Set(taken.map((n) => n.toLowerCase()));
  const names: string[] = [];
  for (let n = 2; names.length < count; n++) {
    const name = `${vm}-${n}`;
    if (!used.has(name.toLowerCase())) names.push(name);
  }
  return names;
}

export type RunnerCountPlan =
  | { kind: "add"; count: number }
  | { kind: "remove"; runners: GhRunnerInfo[] }
  | { kind: "none" }
  | { kind: "error"; error: string };

/**
 * How to bring a VM to `target` runners. Removes offline runners first, then idle ones, highest number
 * first within each; never a busy runner.
 */
export function planRunnerCount(vm: string, runners: GhRunnerInfo[], target: number): RunnerCountPlan {
  if (!Number.isInteger(target) || target < 0 || target > MAX_RUNNERS_PER_VM) {
    return { kind: "error", error: `Runner count must be a whole number from 0 to ${MAX_RUNNERS_PER_VM}.` };
  }
  const diff = target - runners.length;
  if (diff === 0) return { kind: "none" };
  if (diff > 0) return { kind: "add", count: diff };
  const removable = runners
    .filter((r) => !r.busy)
    .sort(
      (a, b) =>
        Number(a.status === "online") - Number(b.status === "online") ||
        (runnerNumber(vm, b.name) ?? 0) - (runnerNumber(vm, a.name) ?? 0),
    );
  if (removable.length < -diff) {
    const busy = runners.length - removable.length;
    return {
      kind: "error",
      error: `${vm} has ${busy} busy ${busy === 1 ? "runner" : "runners"}, so it cannot go down to ${target} now. Wait for the jobs to finish.`,
    };
  }
  return { kind: "remove", runners: removable.slice(0, -diff) };
}

export interface AddRunnerParams {
  /** Account the runner runs as; its home holds `runners/<name>`. */
  user: string;
  name: string;
  release: RunnerRelease;
  arch: "x64" | "arm64";
  registrationUrl: string;
  /** Registration token, valid for one hour. */
  token: string;
  labels: string[];
}

/**
 * Root script (`sudo bash -s`, read from stdin) that installs one more runner on a VM that already has
 * the runner's dependencies: `~/runners/<name>`, registered with config.sh and kept running by pm2.
 * The tarball is checked against its published SHA-256 and kept in `~/runners/.cache` for the next runner.
 */
export function addRunnerScript(p: AddRunnerParams): string {
  const config = [
    "./config.sh --unattended",
    `--url ${shq(p.registrationUrl)}`,
    `--token ${shq(p.token)}`,
    `--name ${shq(p.name)}`,
    "--work _work",
    ...(p.labels.length ? [`--labels ${shq(p.labels.join(","))}`] : []),
  ].join(" ");
  return `#!/bin/bash
# Written by Flightdeck: adds runner ${p.name.replace(/[^A-Za-z0-9._-]/g, "")}.
set -Eeuo pipefail
# The whole script is parsed before anything runs, so no command can read the rest of it from stdin.
main() {
  user=${shq(p.user)}
  home=$(getent passwd "$user" | cut -d: -f6)
  if [ -z "$home" ]; then echo "There is no user $user on this VM." >&2; exit 1; fi
  root="$home/runners"
  dir="$root/"${shq(p.name)}
  tarball="$root/.cache/"${shq(`actions-runner-linux-${p.arch}-${p.release.version}.tar.gz`)}
  if [ -e "$dir" ]; then echo "$dir already exists on the VM." >&2; exit 1; fi
  install -d -o "$user" -g "$user" "$root" "$root/.cache"
  if ! printf '%s  %s\\n' ${shq(p.release.sha256)} "$tarball" | sha256sum -c --status 2>/dev/null; then
    curl -fsSL -o "$tarball.part" ${shq(p.release.url)}
    printf '%s  %s\\n' ${shq(p.release.sha256)} "$tarball.part" | sha256sum -c --status \\
      || { rm -f "$tarball.part"; echo "The runner download did not match its published SHA-256." >&2; exit 1; }
    mv "$tarball.part" "$tarball"
  fi
  # Until config.sh has registered the runner, a failure leaves nothing behind.
  trap 'rm -rf "$dir"' ERR
  install -d -o "$user" -g "$user" "$dir"
  tar xzf "$tarball" -C "$dir"
  chown -R "$user:$user" "$dir"
  cd "$dir"
  # Not grep -q: it would close the pipe early and pipefail would read that as "missing".
  if ! ldconfig -p | grep libicu >/dev/null; then ./bin/installdependencies.sh; fi
  sudo -u "$user" -H ${config}
  trap - ERR
${pm2Lines(p.name).map((l) => `  ${l}`).join("\n")}
  echo "Installed $dir"
}
main </dev/null
`;
}

/** What the remove script printed. */
export interface RemoveRunnerResult {
  result: "removed" | "busy" | "not-found";
  dir?: string;
  steps?: string[];
}

/**
 * Root script (`sudo python3 -`) that removes one runner from its VM: finds the folder whose `.runner`
 * names it (only `~/actions-runner` or `~/runners/*`), refuses while a job runs there, stops its systemd
 * unit, pm2 app or bare listener, then deletes the folder. Prints one JSON line (`RemoveRunnerResult`).
 * The GitHub registration is deleted afterwards through the API.
 */
export function removeRunnerScript(p: { user: string; name: string }): string {
  // JSON strings are valid Python string literals.
  return `# Written by Flightdeck: removes runner ${p.name.replace(/[^A-Za-z0-9._-]/g, "")}.
import glob, json, os, pwd, shutil, signal, subprocess, sys, time

USER = ${JSON.stringify(p.user)}
NAME = ${JSON.stringify(p.name)}
HOME = os.path.realpath(pwd.getpwnam(USER).pw_dir)
PLACES = [os.path.join(HOME, "actions-runner")] + sorted(glob.glob(os.path.join(HOME, "runners", "*")))


def done(result, **extra):
    print(json.dumps(dict(result=result, **extra)))
    sys.exit(0)


def agent(d):
    try:
        with open(os.path.join(d, ".runner"), encoding="utf-8-sig") as f:
            return json.load(f).get("agentName")
    except Exception:
        return None


def in_dir(pid, d):
    try:
        exe = os.path.realpath("/proc/%s/exe" % pid)
    except OSError:
        exe = ""
    try:
        with open("/proc/%s/cmdline" % pid, "rb") as f:
            cmd = f.read().replace(b"\\0", b" ").decode(errors="replace")
    except OSError:
        return None
    return cmd if exe.startswith(d + "/") or (d + "/") in cmd else None


def pids(d, needle):
    return [int(p) for p in os.listdir("/proc") if p.isdigit() and needle in (in_dir(p, d) or "")]


found = [d for d in PLACES if os.path.isdir(d) and not os.path.islink(d) and agent(d) == NAME]
if not found:
    done("not-found")
d = os.path.realpath(found[0])
if not (d == os.path.join(HOME, "actions-runner") or os.path.dirname(d) == os.path.join(HOME, "runners")):
    raise SystemExit("Refusing to delete %s: not a runner folder." % d)
if pids(d, "Runner.Worker"):
    done("busy", dir=d)

steps = []
if os.path.exists(os.path.join(d, ".service")):
    with open(os.path.join(d, ".service")) as f:
        unit = f.read().strip()
    for action in ("stop", "uninstall"):
        subprocess.run(["./svc.sh", action], cwd=d, capture_output=True, timeout=120)
    steps.append("Stopped and removed systemd unit %s" % unit)


def pm2(*args):
    for cmd in (["sudo", "-u", USER, "-H", "pm2"] + list(args), ["sudo", "-u", USER, "-H", "bash", "-lc", " ".join(("pm2",) + args)]):
        try:
            out = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if out.returncode == 0:
            return out.stdout
    return None


apps = []
# pm2 prints "[PM2] Spawning…" lines first when its daemon was not running.
for line in reversed((pm2("jlist") or "").splitlines()):
    if line.startswith("[{") or line == "[]":
        try:
            apps = json.loads(line)
            break
        except ValueError:
            pass
for app in apps:
    env = app.get("pm2_env") or {}
    paths = [env.get("pm_cwd") or "", env.get("pm_exec_path") or ""]
    if any(p == d or p.startswith(d + "/") for p in paths):
        pm2("delete", str(app.get("pm_id")))
        pm2("save")
        steps.append("Deleted pm2 app %s" % app.get("name"))

left = pids(d, "Runner.Listener")
for pid in left:
    os.kill(pid, signal.SIGTERM)
for _ in range(20):
    if not pids(d, "Runner.Listener"):
        break
    time.sleep(0.5)
for pid in pids(d, "Runner.Listener"):
    os.kill(pid, signal.SIGKILL)
if left:
    steps.append("Stopped the runner listener")

shutil.rmtree(d)
steps.append("Deleted %s" % d)
done("removed", dir=d, steps=steps)
`;
}
