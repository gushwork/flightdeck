import { describe, expect, it } from "vitest";
import { azArgs, azureWorking, blockedReason, inputError, parseManageAction, removeNodeArgs, restartArgs, windowArgs } from "./manage-plan";
import type { AksPool, ArcNode, ArcRunner, ArcRunnerSet, ArcSnapshot, ManageAction, NewPool, RunnerSettings } from "./types";

const GI = 2 ** 30;
const settings: RunnerSettings = { cpuRequest: 500, cpuLimit: 2000, memoryRequest: 1024, memoryLimit: 8192, image: "acme.azurecr.io/runner:stable", pullPolicy: "Always", pool: null, spread: false, keepNode: false };
const pool = (o: Partial<AksPool> = {}): AksPool => ({
  name: "main", mode: "System", size: "Standard_D4ads_v7", count: 2, autoscale: null, spot: false, maxPods: 250, diskGb: 220, labels: {}, taints: [], version: "1.36.6", image: null,
  provisioning: "Succeeded", maxSurge: "10%", drainMinutes: null, ...o,
});
const node = (name: string, o: Partial<ArcNode> = {}): ArcNode => ({
  name, ready: true, pool: "main", paused: false, runsArc: false, total: 6, limit: null, held: 0, allocatable: { cpu: 3860, memory: 11 * GI }, system: { cpu: 500, memory: GI }, runners: [], used: null, fits: 5, ...o,
});
const runner = (name: string, onNode: string | null, state: ArcRunner["state"] = "busy"): ArcRunner => ({ name, namespace: "ns", set: "cron", state, node: onNode, startedAt: null, job: null, reason: null });
const set = (o: Partial<ArcRunnerSet> = {}): ArcRunnerSet => ({
  name: "cron", namespace: "ns", labels: ["cron"], scope: null, min: 1, max: 6, paused: false, registered: true, listening: true, request: { cpu: 500, memory: GI }, settings, sharedLabels: [], ...o,
});
function snap(o: Partial<Omit<ArcSnapshot, "cluster">> & { cluster?: Partial<ArcSnapshot["cluster"]> } = {}): ArcSnapshot {
  const { cluster, ...rest } = o;
  return {
    cluster: {
      resourceGroup: "rg", cluster: "c", location: "centralus", version: "1.36.6", provisioning: "Succeeded", running: true, nodeSize: null, tier: "Free", upgradeChannel: "none", nodeOsChannel: "None",
      autoscaler: { unneededMinutes: 10, afterAddMinutes: 10, threshold: 0.5 }, pools: [pool()], ...cluster,
    },
    steps: [], nodes: [node("a"), node("b")], sets: [set()], runners: [], slot: { set: "cron", request: { cpu: 500, memory: GI } }, outsideLabels: [], leftoverLimits: [], relabelling: [], githubError: null, collectedAt: "", ...rest,
  };
}
const quiet = { sets: [set({ paused: true })], runners: [] };
const newPool = (o: Partial<NewPool> = {}): ManageAction => ({ action: "add-pool", name: "heavy", size: "Standard_D8ads_v7", mode: "User", count: 1, autoscale: null, spot: false, os: "AzureLinux", diskGb: null, labels: {}, taints: [], ...o });

describe("changes that could stop a running job", () => {
  const risky: ManageAction[] = [{ action: "stop" }, { action: "upgrade", version: "1.37.2" }, { action: "update-image", pool: "main" }, { action: "scale-pool", pool: "main", count: 1 }];
  it.each(risky)("$action is refused while a set takes jobs, even with none running", (a) => expect(blockedReason(snap(), a)).toMatch(/pause/i));
  it.each(risky)("$action is refused while a paused set still has a job", (a) => {
    expect(blockedReason(snap({ sets: [set({ paused: true })], runners: [runner("r", "a")] }), a)).not.toBeNull();
  });
  it.each(risky)("$action is allowed once everything is quiet", (a) => expect(blockedReason(snap(quiet), a)).toBeNull());
  it("ignores runners that already ended", () => expect(blockedReason(snap({ ...quiet, runners: [runner("x", "a", "finishing"), runner("y", "a", "failed")] }), { action: "stop" })).toBeNull());

  it.each(["restart-node", "remove-node"] as const)("%s needs that node paused and empty, not the whole cluster", (action) => {
    const a: ManageAction = { action, node: "a" };
    expect(blockedReason(snap({ runners: [runner("r", "b")] }), a)).toMatch(/Pause this node/);
    const paused = [node("a", { paused: true }), node("b")];
    expect(blockedReason(snap({ nodes: paused, runners: [runner("r", "a")] }), a)).toBe("Wait for 1 runner here to finish first.");
    // An idle runner can get a job at any moment.
    expect(blockedReason(snap({ nodes: paused, runners: [runner("r", "a", "idle")] }), a)).toMatch(/Wait for 1 runner/);
    expect(blockedReason(snap({ nodes: paused, runners: [runner("r", "b")] }), a)).toBeNull();
  });
  it("lets a pool grow at any time", () => expect(blockedReason(snap({ runners: [runner("r", "a")] }), { action: "scale-pool", pool: "main", count: 3 })).toBeNull());
  it("asks for protected runners before a pool may shrink by itself", () => {
    const a: ManageAction = { action: "autoscale-pool", pool: "main", min: 1, max: 4 };
    expect(blockedReason(snap(), a)).toMatch(/Keep its node.*cron/);
    expect(blockedReason(snap({ sets: [set({ settings: { ...settings, keepNode: true } })] }), a)).toBeNull();
    expect(blockedReason(snap({ sets: [set({ settings: { ...settings, pool: "other" } })] }), a)).toBeNull();
  });
  it("keeps that protection while a pool scales by itself", () => {
    const s = snap({ cluster: { pools: [pool({ autoscale: { min: 1, max: 4 } })] } });
    expect(blockedReason(s, { action: "set-runner", namespace: "ns", set: "cron", settings })).toMatch(/Keep its node/);
    expect(blockedReason(s, { action: "set-runner", namespace: "ns", set: "cron", settings: { ...settings, keepNode: true } })).toBeNull();
  });
});

describe("changes that would leave runners with nowhere to go", () => {
  const two = { pools: [pool(), pool({ name: "heavy", mode: "User", count: 1 })] };
  it("keeps the last system pool and its last node", () => {
    expect(blockedReason(snap({ ...quiet, cluster: { pools: [pool(), pool({ name: "x", mode: "User" })] } }), { action: "delete-pool", pool: "main" })).toMatch(/has to stay/);
    expect(blockedReason(snap({ ...quiet, cluster: { pools: [pool({ count: 1 })] } }), { action: "remove-node", node: "a" })).toMatch(/last node/);
    expect(blockedReason(snap(quiet), { action: "scale-pool", pool: "main", count: 0 })).toMatch(/at least one node/);
  });
  it("does not delete a pool that a set has chosen", () => {
    const chosen = set({ paused: true, settings: { ...settings, pool: "heavy" } });
    expect(blockedReason(snap({ sets: [chosen], cluster: two }), { action: "delete-pool", pool: "heavy" })).toMatch(/nowhere to run/);
    expect(blockedReason(snap({ ...quiet, cluster: two }), { action: "delete-pool", pool: "heavy" })).toBeNull();
  });
  it("does not put a taint on the only pool a set can use", () => {
    const a = (taints: string[]): ManageAction => ({ action: "configure-pool", pool: "main", labels: {}, taints, maxSurge: "1", drainMinutes: 30 });
    expect(blockedReason(snap(), a(["x=y:NoSchedule"]))).toMatch(/can only run on this pool/);
    expect(blockedReason(snap(), a(["x=y:PreferNoSchedule"]))).toBeNull();
    expect(blockedReason(snap({ cluster: two }), a(["x=y:NoSchedule"]))).toBeNull();
  });
});

describe("when Azure or the cluster is not ready", () => {
  it("waits for the last Azure change, but still allows changes inside the cluster", () => {
    const s = snap({ ...quiet, cluster: { pools: [pool({ provisioning: "Scaling" })] } });
    expect(azureWorking(s.cluster)).toBe("Scaling");
    expect(blockedReason(s, newPool())).toMatch(/still working.*scaling/);
    expect(blockedReason(s, { action: "pause-node", node: "a" })).toBeNull();
  });
  it("only starts a stopped cluster", () => {
    const s = snap({ nodes: [], sets: [], cluster: { running: false } });
    expect(blockedReason(s, { action: "start" })).toBeNull();
    expect(blockedReason(s, { action: "stop" })).toBe("Start the cluster first.");
    expect(blockedReason(snap(), { action: "start" })).toMatch(/already running/);
  });
  it("clears the limit of a node that is gone", () => expect(blockedReason(snap(), { action: "clear-limit", node: "gone" })).toBeNull());
  it("refuses a second pool with the same name", () => expect(blockedReason(snap(), newPool({ name: "main" }))).toMatch(/already a pool/));
});

describe("input", () => {
  const configure = (o: object) => ({ action: "configure-pool", pool: "main", labels: {}, taints: [], maxSurge: "33%", drainMinutes: 30, ...o }) as ManageAction;
  it.each<ManageAction>([
    { action: "pause-node", node: "../secrets" }, { action: "pause-node", node: "--all" }, { action: "scale-pool", pool: "--help", count: 1 }, { action: "scale-pool", pool: "main", count: NaN },
    { action: "scale-pool", pool: "main", count: 51 }, { action: "upgrade", version: "--yes" }, { action: "set-tier", tier: "Premium" }, { action: "set-updates", upgradeChannel: "x", nodeOsChannel: "None" },
    { action: "set-window", day: "Sunday", start: "3:00", hours: 4, utcOffset: "+05:30" }, { action: "set-window", day: "Sunday", start: "03:00", hours: 2, utcOffset: "+05:30" },
    { action: "set-autoscaler", unneededMinutes: 10, afterAddMinutes: 10, threshold: 1.5 }, newPool({ name: "Heavy" }), newPool({ size: "--priority" }), newPool({ mode: "System", spot: true }),
    newPool({ autoscale: { min: 3, max: 2 } }), newPool({ mode: "System", autoscale: { min: 0, max: 2 } }), newPool({ diskGb: 5 }), newPool({ labels: { "kubernetes.azure.com/mode": "system" } }),
    configure({ taints: ["a=b:NoExecute"] }), configure({ taints: ["--x"] }), configure({ labels: { "--x": "y" } }), configure({ labels: { a: "b c" } }), configure({ maxSurge: "0" }), configure({ maxSurge: "200%" }),
  ])("refuses %j", (a) => expect(inputError(a)).not.toBeNull());
  it.each<ManageAction>([
    newPool(), newPool({ autoscale: { min: 0, max: 3 }, spot: true, labels: { team: "data" }, taints: ["runners=heavy:NoSchedule"], diskGb: 128 }), configure({ labels: { "acme.dev/tier": "large", empty: "" }, taints: ["only:PreferNoSchedule"] }),
    { action: "set-window", day: "Sunday", start: "03:00", hours: 4, utcOffset: "+05:30" }, { action: "upgrade", version: "1.37.2" },
  ])("accepts %j", (a) => expect(inputError(a)).toBeNull());

  it("reads a request, drops unknown fields and refuses a wrong shape", () => {
    expect(parseManageAction({ action: "scale-pool", pool: "main", count: 3, extra: "x" })).toEqual({ action: "scale-pool", pool: "main", count: 3 });
    expect(parseManageAction({ action: "set-runner", namespace: "ns", set: "cron", settings })).toEqual({ action: "set-runner", namespace: "ns", set: "cron", settings });
    for (const bad of [null, "stop", {}, { action: "toString" }, { action: "constructor" }, { action: "scale-pool", pool: "main", count: "3" }, { action: "set-runner", namespace: "ns", set: "cron", settings: { ...settings, image: 1 } }, { action: "configure-pool", pool: "main", labels: ["a"], taints: [], maxSurge: "1", drainMinutes: 1 }]) {
      expect(parseManageAction(bad)).toBeNull();
    }
  });
});

describe("az commands", () => {
  const cluster = snap().cluster;
  const args = (a: ManageAction, pools = [pool()]) => azArgs({ ...cluster, pools }, a)?.join(" ");
  it("never waits for Azure to finish", () => {
    for (const a of [{ action: "stop" }, { action: "start" }, { action: "upgrade", version: "1.37.2" }, { action: "delete-pool", pool: "main" }, newPool()] as ManageAction[]) expect(args(a)).toMatch(/--no-wait$/);
    expect(removeNodeArgs(cluster, "main", "a").at(-1)).toBe("--no-wait");
  });
  it("turns autoscaling on, or changes it when it is on already", () => {
    const a: ManageAction = { action: "autoscale-pool", pool: "main", min: 1, max: 4 };
    expect(args(a)).toContain("--enable-cluster-autoscaler --min-count 1 --max-count 4");
    expect(args(a, [pool({ autoscale: { min: 1, max: 2 } })])).toContain("--update-cluster-autoscaler");
  });
  it("keeps Azure's own labels and taints, and can clear yours", () => {
    const spot = pool({ labels: { "kubernetes.azure.com/scalesetpriority": "spot", old: "1" }, taints: ["kubernetes.azure.com/scalesetpriority=spot:NoSchedule", "old=1:NoSchedule"] });
    const a: ManageAction = { action: "configure-pool", pool: "main", labels: { new: "2" }, taints: [], maxSurge: "1", drainMinutes: 30 };
    expect(args(a, [spot])).toContain("--labels kubernetes.azure.com/scalesetpriority=spot new=2 --node-taints kubernetes.azure.com/scalesetpriority=spot:NoSchedule --max-surge 1");
    expect(azArgs(cluster, { ...a, labels: {} })).toEqual(expect.arrayContaining(["--labels", "", "--node-taints", ""]));
  });
  it("adds a Spot pool that scales by itself", () => {
    const text = args(newPool({ spot: true, autoscale: { min: 0, max: 3 }, taints: ["a=b:NoSchedule"], labels: { team: "data" } }));
    expect(text).toContain("--name heavy --node-vm-size Standard_D8ads_v7 --mode User --os-sku AzureLinux --enable-cluster-autoscaler --min-count 0 --max-count 3 --node-count 0 --priority Spot --eviction-policy Delete --labels team=data --node-taints a=b:NoSchedule");
  });
  it("restarts only that machine", () => {
    const id = "azure:///subscriptions/0-0/resourceGroups/mc_rg_c_centralus/providers/Microsoft.Compute/virtualMachineScaleSets/aks-main-1-vmss/virtualMachines/12";
    expect(restartArgs(id)?.join(" ")).toBe("vmss restart -g mc_rg_c_centralus -n aks-main-1-vmss --instance-ids 12 --no-wait");
    for (const bad of [undefined, "", "aws:///i-1", `${id}/x`, id.replace("mc_rg_c_centralus", "--ids"), id.replace("aks-main-1-vmss", "--ids")]) expect(restartArgs(bad)).toBeNull();
  });
  it("writes the window with its time zone", () => {
    expect(windowArgs(cluster, "add", "w", { day: "Sunday", start: "03:00", hours: 4, utcOffset: "-07:00" }).join(" ")).toContain("--day-of-week Sunday --start-time 03:00 --duration 4 --utc-offset=-07:00");
    expect(windowArgs(cluster, "delete", "w")).not.toContain("--schedule-type");
  });
});
