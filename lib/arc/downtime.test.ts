import { describe, expect, it } from "vitest";
import { downtimeOf } from "./downtime";
import { HELP, type Help } from "./help";
import { CHANNEL_TEXT, NODE_OS_CHANNELS, NODE_OS_TEXT, UPGRADE_CHANNELS, blockedReason, inputError } from "./manage-plan";
import type { AksPool, ArcNode, ArcRunnerSet, ArcSnapshot, ManageAction, RunnerSettings } from "./types";

const GI = 2 ** 30;
const settings: RunnerSettings = { cpuRequest: 500, cpuLimit: 2000, memoryRequest: 1024, memoryLimit: 8192, image: "acme.azurecr.io/runner:stable", pullPolicy: "Always", pool: null, spread: false, keepNode: false };
const pool = (o: Partial<AksPool> = {}): AksPool => ({
  name: "main", mode: "System", size: "Standard_D4ads_v7", count: 2, autoscale: null, spot: false, maxPods: 250, diskGb: 220, labels: {}, taints: [], version: null, image: null,
  provisioning: "Succeeded", maxSurge: "1", drainMinutes: 30, ...o,
});
const node = (name: string, o: Partial<ArcNode> = {}): ArcNode => ({
  name, ready: true, pool: "main", paused: false, runsArc: false, total: 6, limit: null, held: 0, allocatable: { cpu: 3860, memory: 11 * GI }, system: { cpu: 500, memory: GI }, runners: [], used: null, fits: 5, ...o,
});
const set = (o: Partial<ArcRunnerSet> = {}): ArcRunnerSet => ({
  name: "cron", namespace: "ns", labels: ["cron"], scope: null, min: 1, max: 6, paused: false, registered: true, listening: true, request: { cpu: 500, memory: GI }, settings, sharedLabels: [], ...o,
});
const snap = ({ cluster, ...rest }: Partial<Omit<ArcSnapshot, "cluster">> & { cluster?: Partial<ArcSnapshot["cluster"]> } = {}): ArcSnapshot => ({
  cluster: {
    resourceGroup: "rg", cluster: "c", location: "centralus", version: "1.36.6", provisioning: "Succeeded", running: true, nodeSize: null, tier: "Free", upgradeChannel: "none", nodeOsChannel: "NodeImage",
    autoscaler: { unneededMinutes: 10, afterAddMinutes: 10, threshold: 0.5 }, pools: [pool()], ...cluster,
  },
  steps: [], nodes: [node("a"), node("b")], sets: [set()], runners: [], slot: { set: "cron", request: { cpu: 500, memory: GI } }, outsideLabels: [], leftoverLimits: [], relabelling: [], githubError: null, collectedAt: "", ...rest,
});
const kinds = (s: ArcSnapshot, a: ManageAction) => downtimeOf(s, a).map((d) => d.kind);
const updates = (upgradeChannel: string, nodeOsChannel: string): Extract<ManageAction, { action: "set-updates" }> => ({ action: "set-updates", upgradeChannel, nodeOsChannel });
const runner = (o: Partial<RunnerSettings>): ManageAction => ({ action: "set-runner", namespace: "ns", set: "cron", settings: { ...settings, ...o } });

describe("space that a node change takes away", () => {
  const pause: ManageAction = { action: "pause-node", node: "a" };
  it("says nothing while the other nodes hold every runner the sets may start", () => expect(downtimeOf(snap(), pause)).toEqual([]));
  it("warns when they hold fewer", () => {
    expect(downtimeOf(snap({ sets: [set({ max: 8 })] }), pause)).toEqual([{ kind: "wait", text: expect.stringMatching(/space for 6 runners at once.*up to 8/) }]);
    expect(downtimeOf(snap({ sets: [set({ max: null })] }), pause)[0].text).toMatch(/any number/);
  });
  it("calls it downtime when no other node takes runners", () => {
    expect(kinds(snap({ nodes: [node("a")] }), pause)).toEqual(["down"]);
    expect(kinds(snap({ nodes: [node("a"), node("b", { paused: true })] }), pause)).toEqual(["down"]);
    expect(kinds(snap({ nodes: [node("a"), node("b", { ready: false })] }), pause)).toEqual(["down"]);
    expect(kinds(snap({ nodes: [node("a"), node("b", { limit: { max: 0, stale: false } })] }), pause)).toEqual(["down"]);
  });
  it("counts what a limit keeps", () => {
    expect(kinds(snap(), { action: "set-limit", node: "a", max: 0 })).toEqual([]);
    expect(kinds(snap({ sets: [set({ max: 8 })] }), { action: "set-limit", node: "a", max: 1 })).toEqual(["wait"]);
    expect(kinds(snap({ sets: [set({ max: 8 })] }), { action: "set-limit", node: "a", max: 2 })).toEqual([]);
    expect(kinds(snap({ nodes: [node("a")] }), { action: "set-limit", node: "a", max: 0 })).toEqual(["down"]);
  });
  it.each(["restart-node", "remove-node"] as const)("%s of the controller's node stops new jobs everywhere", (action) => {
    expect(downtimeOf(snap({ nodes: [node("a", { paused: true, runsArc: true }), node("b")] }), { action, node: "a" })).toEqual([{ kind: "down", text: expect.stringMatching(/anywhere on the cluster/) }]);
    expect(kinds(snap({ nodes: [node("a", { paused: true }), node("b")] }), { action, node: "a" })).toEqual([]);
  });
});

describe("automatic updates", () => {
  it("warns that Azure does not wait for jobs", () => {
    expect(kinds(snap(), updates("none", "NodeImage"))).toEqual(["stops"]);
    expect(kinds(snap(), updates("patch", "None"))).toEqual(["stops"]);
    expect(kinds(snap(), updates("none", "None"))).toEqual([]);
  });
  it("refuses a switch that rebuilds every node at once until all is quiet", () => {
    const quiet = { sets: [set({ paused: true })] };
    const own = { cluster: { nodeOsChannel: "Unmanaged" } };
    for (const [s, a] of [[{}, updates("none", "Unmanaged")], [own, updates("none", "None")], [own, updates("none", "NodeImage")]] as const) {
      expect(kinds(snap(s), a)[0]).toBe("down");
      expect(blockedReason(snap(s), a)).toMatch(/Pause cron first/);
      expect(blockedReason(snap({ ...s, ...quiet }), a)).toBeNull();
    }
    expect(blockedReason(snap(), updates("none", "SecurityPatch"))).toBeNull();
    expect(blockedReason(snap(own), updates("patch", "Unmanaged"))).toBeNull();
  });
  it("knows that one Kubernetes choice fixes the node choice", () => {
    expect(inputError(updates("node-image", "None"))).toMatch(/New image every week/);
    expect(inputError(updates("node-image", "NodeImage"))).toBeNull();
  });
});

describe("other changes", () => {
  it("warns about an image, a lower memory limit and replaced runners", () => {
    expect(kinds(snap(), runner({ image: "acme.azurecr.io/runner:new" }))).toEqual(["risk", "wait"]);
    expect(downtimeOf(snap(), runner({ memoryLimit: 1536 }))[0]).toEqual({ kind: "stops", text: expect.stringMatching(/more than 1\.5 GB/) });
    expect(kinds(snap(), runner({ memoryLimit: null }))).toEqual(["wait"]);
    expect(kinds(snap({ sets: [set({ settings: { ...settings, memoryLimit: null } })] }), runner({}))).toEqual(["stops", "wait"]);
    expect(kinds(snap({ sets: [set({ paused: true })] }), runner({ cpuRequest: 1000 }))).toEqual([]);
  });
  it("always warns before stopping, upgrading or replacing nodes", () => {
    expect(kinds(snap(), { action: "stop" })).toEqual(["down", "risk"]);
    expect(kinds(snap(), { action: "upgrade", version: "1.37.2" })).toEqual(["down"]);
    expect(kinds(snap(), { action: "update-image", pool: "main" })).toEqual(["down"]);
  });
  it("only warns about fewer nodes, not more", () => {
    expect(kinds(snap(), { action: "scale-pool", pool: "main", count: 3 })).toEqual([]);
    expect(kinds(snap(), { action: "scale-pool", pool: "main", count: 1 })).toEqual(["wait"]);
    expect(kinds(snap(), { action: "scale-pool", pool: "main", count: 0 })).toEqual(["down"]);
  });
  it("names the sets a new taint keeps out", () => {
    const a = (taints: string[]): ManageAction => ({ action: "configure-pool", pool: "main", labels: {}, taints, maxSurge: "1", drainMinutes: 30 });
    expect(downtimeOf(snap(), a(["x=y:NoSchedule"]))[0].text).toMatch(/runners of cron/);
    expect(kinds(snap(), a(["x=y:PreferNoSchedule"]))).toEqual([]);
    expect(kinds(snap({ cluster: { pools: [pool({ taints: ["x=y:NoSchedule"] })] } }), a(["x=y:NoSchedule"]))).toEqual([]);
  });
});

describe("info texts", () => {
  const options = (h: Help) => h.change?.map(([when]) => when);
  it("explain every automatic update choice by its name on the page", () => {
    expect(options(HELP.kubernetesUpdates)).toEqual(UPGRADE_CHANNELS.map((c) => CHANNEL_TEXT[c]));
    expect(options(HELP.nodeUpdates)).toEqual(NODE_OS_CHANNELS.map((c) => NODE_OS_TEXT[c]));
  });
  it("stay short enough for a tooltip", () => {
    for (const [id, h] of Object.entries<Help>(HELP)) for (const text of [h.what, h.downtime?.text ?? "", ...(h.change ?? []).map(([, then]) => then)]) expect(text.length, `${id}: ${text}`).toBeLessThanOrEqual(260);
  });
});
