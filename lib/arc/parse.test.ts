import { describe, expect, it } from "vitest";
import { targetError } from "./config";
import {
  PAUSED_ANNOTATION, buildSnapshot, cpuToMilli, fitsIn, limitsError, limitsPatch, memoryToBytes, pausePatch, relabelError, relabelledSet, resumePatch, runnerState, sharedWith,
  type KubePod, type KubeRunner, type KubeRunnerSet, type RawCluster,
} from "./parse";
import type { AksCluster } from "./types";

const GI = 2 ** 30;
const cluster: AksCluster = { resourceGroup: "rg", cluster: "c", location: "centralus", version: "1.36.6", provisioning: "Succeeded", running: true, nodeSize: "Standard_D4ads_v7",
  tier: "Free", upgradeChannel: "none", nodeOsChannel: "NodeImage", autoscaler: { unneededMinutes: 10, afterAddMinutes: 10, threshold: 0.5 }, pools: [],
};

function pod(name: string, node: string | undefined, cpu: string, memory: string, extra: Partial<KubePod["status"]> = {}, namespace = "arc-runners"): KubePod {
  return {
    metadata: { name, namespace },
    spec: { nodeName: node, containers: [{ resources: { requests: { cpu, memory } } }] },
    status: { phase: "Running", startTime: "2026-12-23T10:00:00Z", conditions: [{ type: "Ready", status: "True" }], ...extra },
  };
}

function runner(name: string, status: KubeRunner["status"]): KubeRunner {
  return { metadata: { name, namespace: "arc-runners", labels: { "actions.github.com/scale-set-name": "cron" } }, status };
}

function set(overrides: Partial<KubeRunnerSet["spec"]> = {}, annotations?: Record<string, string>): KubeRunnerSet {
  return {
    metadata: { name: "cron", namespace: "arc-runners", annotations },
    spec: {
      githubConfigUrl: "https://github.com/enterprises/acme", githubConfigSecret: "token",
      runnerScaleSetLabels: ["self-hosted", "linux", "x64", "nightly"], minRunners: 1, maxRunners: 6,
      template: { spec: { containers: [{ name: "runner", resources: { requests: { cpu: "500m", memory: "1Gi" } } }] } },
      ...overrides,
    },
  };
}

function raw(overrides: Partial<RawCluster> = {}): RawCluster {
  return {
    nodes: [{ metadata: { name: "node-a" }, status: { allocatable: { cpu: "3860m", memory: "14Gi" }, conditions: [{ type: "Ready", status: "True" }] } }],
    pods: [
      pod("coredns", "node-a", "360m", "1Gi", {}, "kube-system"),
      pod("cron-listener", "node-a", "0", "0", {}, "arc-systems"),
      pod("cron-busy", "node-a", "500m", "1Gi"),
      pod("cron-idle", "node-a", "500m", "1Gi"),
      pod("old", "node-a", "2", "8Gi", { phase: "Succeeded" }),
    ],
    metrics: [{ metadata: { name: "node-a" }, usage: { cpu: "412345678n", memory: "2097152Ki" } }],
    arc: {
      sets: [set()],
      runners: [
        runner("cron-idle", { phase: "Pending", ready: true }),
        runner("cron-busy", { phase: "Running", ready: true, jobId: "1", jobDisplayName: "sync", jobRepositoryName: "acme/app", workflowRunId: 42 }),
      ],
      listeners: [{ metadata: { name: "cron-listener", namespace: "arc-systems" }, spec: { autoscalingRunnerSetName: "cron", autoscalingRunnerSetNamespace: "arc-runners" } }],
    },
    controllers: [{ metadata: { name: "arc" }, status: { readyReplicas: 1 } }],
    secrets: ["arc-runners/token"],
    relabels: [],
    limits: [],
    github: [{ name: "vm-1", labels: ["self-hosted", "Linux", "Nightly"] }, { name: "vm-2", labels: ["other"] }, { name: "cron-idle", labels: ["nightly"] }],
    ...overrides,
  };
}

const snap = (o: Partial<RawCluster> = {}) => buildSnapshot(cluster, raw(o), "2026-12-23T10:05:00Z");

describe("quantities", () => {
  it.each([["500m", 500], ["2", 2000], ["0.5", 500], ["412345678n", 412], ["1500u", 2], [undefined, 0], ["bad", 0]])("cpu %s", (t, n) => expect(cpuToMilli(t)).toBe(n));
  it.each([["1Gi", GI], ["131072Ki", 2 ** 27], ["500M", 5e8], ["1024", 1024], [undefined, 0], ["1Xi", 0]])("memory %s", (t, n) => expect(memoryToBytes(t)).toBe(n));
});

describe("runnerState", () => {
  it("treats ARC's Pending phase as idle once the runner is online", () => {
    expect(runnerState(runner("r", { phase: "Pending", ready: true }))).toBe("idle");
    expect(runnerState(runner("r", { phase: "Pending" }))).toBe("starting");
    expect(runnerState(runner("r", undefined))).toBe("starting");
  });
  it("is busy as soon as a job is recorded, even before the phase changes", () => {
    expect(runnerState(runner("r", { phase: "Pending", ready: true, jobId: "9" }))).toBe("busy");
  });
  it("reports failed and outdated runners as failed", () => {
    expect(runnerState(runner("r", { phase: "Failed" }))).toBe("failed");
    expect(runnerState(runner("r", { phase: "Outdated" }))).toBe("failed");
  });
});

describe("buildSnapshot", () => {
  it("splits a node into system, runners and free slots, ignoring finished pods", () => {
    const [node] = snap().nodes;
    expect(node.system).toEqual({ cpu: 360, memory: GI });
    expect(node.runners.map((r) => [r.name, r.state, r.label])).toEqual([["cron-busy", "busy", "sync"], ["cron-idle", "idle", "cron-idle"]]);
    expect(node.fits).toBe(5); // 3860 - 360 - 1000 = 2500m
    expect(node.used).toEqual({ cpu: 412, memory: 2 * GI });
  });
  it("counts what runs beside a runner, such as Docker, but not what ends before it starts", () => {
    const size = (cpu: string, memory: string) => ({ resources: { requests: { cpu, memory } } });
    const beside = { initContainers: [size("2", "8Gi"), { ...size("100m", "256Mi"), restartPolicy: "Always" }] };
    const busy = pod("cron-busy", "node-a", "500m", "1Gi");
    const { arc } = raw();
    const [node] = snap({
      pods: [{ ...busy, spec: { ...busy.spec, ...beside } }],
      arc: { ...arc!, sets: [set({ template: { spec: { containers: [{ name: "runner", ...size("500m", "1Gi") }], ...beside } } })] },
    }).nodes;
    expect(node.runners[0]).toMatchObject({ cpu: 600, memory: 1.25 * GI });
    expect(node.total).toBe(6); // 3860 / 600
  });
  it("lets memory limit the free slots", () => {
    expect(fitsIn({ cpu: 4000, memory: 2.5 * GI }, { cpu: 500, memory: GI })).toBe(2);
    expect(fitsIn({ cpu: -10, memory: GI }, { cpu: 500, memory: GI })).toBe(0);
    expect(fitsIn({ cpu: 4000, memory: GI }, { cpu: 0, memory: 0 })).toBe(0);
  });
  it("offers no slots on a node that is not ready", () => {
    const r = raw();
    r.nodes[0].status.conditions = [{ type: "Ready", status: "False" }];
    expect(buildSnapshot(cluster, r, "").nodes[0]).toMatchObject({ ready: false, fits: 0 });
  });
  it("links a running job to its GitHub run and puts it before idle runners", () => {
    expect(snap().runners.map((r) => r.name)).toEqual(["cron-busy", "cron-idle"]);
    expect(snap().runners[0].job).toEqual({ name: "sync", repo: "acme/app", runUrl: "https://github.com/acme/app/actions/runs/42" });
  });
  it("names other runners that share a label, but not its own runners or the labels every runner has", () => {
    expect(snap().sets[0].sharedLabels).toEqual([{ label: "nightly", runners: ["vm-1"] }]);
  });
  it("lists the labels of runners outside the cluster, for warning before a label is added", () => {
    expect(snap().outsideLabels).toEqual([{ label: "nightly", runners: ["vm-1"] }, { label: "other", runners: ["vm-2"] }]);
    expect(sharedWith(snap().outsideLabels, ["Other", "mine", "linux"])).toEqual([{ label: "Other", runners: ["vm-2"] }]);
  });
  it("shows the set's own name as a label, because ARC always adds it", () => {
    expect(snap().sets[0].labels).toEqual(["self-hosted", "linux", "x64", "nightly", "cron"]);
  });
  it("reports a set that is out for a label change", () => {
    const relabels = [{ metadata: { name: "flightdeck-relabel-cron", namespace: "arc-runners", labels: { "flightdeck.dev/relabel": "cron" } } }];
    expect(snap({ relabels }).relabelling).toEqual([{ namespace: "arc-runners", set: "cron" }]);
  });
  it("says why shared labels are unknown when GitHub fails", () => {
    expect(snap({ github: { error: "rate limited" } })).toMatchObject({ githubError: "rate limited", sets: [{ sharedLabels: [] }] });
  });
  it("explains why a runner is waiting for a node", () => {
    const r = raw();
    r.pods = [pod("cron-idle", undefined, "500m", "1Gi", { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", message: "Insufficient cpu" }] })];
    r.arc!.runners = [runner("cron-idle", { phase: "Pending" })];
    expect(buildSnapshot(cluster, r, "").runners[0]).toMatchObject({ state: "starting", node: null, reason: "Insufficient cpu" });
  });
  it("finishes every setup step on a working cluster", () => expect(snap().steps.every((s) => s.done)).toBe(true));
  it("stops at the missing step", () => {
    const done = (o: Partial<RawCluster>) => snap(o).steps.filter((s) => s.done).map((s) => s.id);
    expect(done({ arc: null, controllers: [] })).toEqual(["cluster"]);
    expect(done({ secrets: [], pods: [] })).toEqual(["cluster", "controller", "set"]);
  });
  it("handles a stopped cluster", () => {
    const s = buildSnapshot({ ...cluster, running: false }, null, "");
    expect(s).toMatchObject({ nodes: [], sets: [], runners: [], slot: null });
    expect(s.steps[0].done).toBe(false);
  });
});

describe("limits", () => {
  it("rejects bad limits", () => {
    expect(limitsError(1, 6)).toBeNull();
    expect(limitsError(0, 0)).toBeNull();
    for (const [a, b] of [[7, 6], [-1, 6], [1.5, 6], [0, 51], [NaN, 1]]) expect(limitsError(a, b)).not.toBeNull();
  });
  it("goes back to the same limits after a pause, including no limit", () => {
    for (const s of [{ min: 1, max: 6 }, { min: 0, max: null }]) {
      const paused = pausePatch(s);
      expect(paused.spec).toEqual({ minRunners: 0, maxRunners: 0 });
      expect(resumePatch(paused.metadata!.annotations[PAUSED_ANNOTATION]!)!.spec).toEqual({ minRunners: s.min, maxRunners: s.max });
    }
    expect(resumePatch(undefined)).toBeNull();
    expect(resumePatch("x,y")).toBeNull();
  });
  it("ends a pause when new limits are set", () => expect(limitsPatch(1, 2).metadata!.annotations[PAUSED_ANNOTATION]).toBeNull());
  it("shows a paused set as paused", () => {
    const r = raw();
    r.arc!.sets = [set({ minRunners: 0, maxRunners: 0 }, { [PAUSED_ANNOTATION]: "1,6" })];
    expect(buildSnapshot(cluster, r, "").sets[0]).toMatchObject({ paused: true, max: 0 });
  });
});

describe("labels", () => {
  const paused = { registered: true, paused: true };
  it("only re-registers a paused set with no active runners", () => {
    expect(relabelError({ registered: true, paused: false }, [], ["a"])).toMatch(/Pause/);
    expect(relabelError(paused, ["busy", "failed"], ["a"])).toMatch(/Wait for 1 runner /);
    expect(relabelError(paused, ["failed", "finishing"], ["a"])).toBeNull();
    expect(relabelError({ registered: false, paused: false }, [], ["a"])).toBeNull();
  });
  it("rejects labels GitHub cannot take", () => expect(relabelError(paused, [], ["bad label"])).toMatch(/Invalid/));
  it("keeps everything but the old registration", () => {
    const old = set({}, { "runner-scale-set-id": "7", "actions.github.com/runner-group-name": "Default", "meta.helm.sh/release-name": "cron", [PAUSED_ANNOTATION]: "1,6" });
    old.metadata.resourceVersion = "9";
    const next = relabelledSet(old, ["scheduled"]);
    expect(next.metadata).toEqual({ name: "cron", namespace: "arc-runners", labels: undefined, annotations: { "meta.helm.sh/release-name": "cron", [PAUSED_ANNOTATION]: "1,6" } });
    expect(next.spec).toEqual({ ...old.spec, runnerScaleSetLabels: ["scheduled"] });
  });
});

describe("targetError", () => {
  it("only accepts names that are safe as az arguments", () => {
    expect(targetError({ resourceGroup: "rg-arc_1.(x)", cluster: "arc-runners" })).toBeNull();
    for (const t of [{ resourceGroup: "--file", cluster: "c" }, { resourceGroup: "rg", cluster: "-n" }, { resourceGroup: "a/b", cluster: "c" }, { resourceGroup: "", cluster: "" }]) {
      expect(targetError(t)).not.toBeNull();
    }
  });
});

describe("node limits and pauses", () => {
  const limit = (max: number, replicas: number, cpu = "500m", node = "node-a") => ({
    metadata: { name: `limit-${node}`, labels: { "flightdeck.dev/limited-node": node }, annotations: { "flightdeck.dev/max-runners": String(max) } },
    spec: { replicas, template: { spec: { containers: [{ resources: { requests: { cpu, memory: String(GI) } } }] } } },
  });
  const held = (n: number) => Array.from({ length: n }, (_, i) => ({ ...pod(`limit-${i}`, "node-a", "500m", "1Gi", {}, "flightdeck-limits"), metadata: { name: `limit-${i}`, namespace: "flightdeck-limits", labels: { "flightdeck.dev/limited-node": "node-a" } } }));

  it("counts placeholders as held back, not as cluster services", () => {
    const [plain] = snap().nodes;
    const [node] = snap({ limits: [limit(4, 3)], pods: [...raw().pods, ...held(3)] }).nodes;
    expect(plain).toMatchObject({ total: 7, fits: 5, held: 0, limit: null, paused: false, runsArc: true });
    expect(node).toMatchObject({ total: 7, fits: 2, held: 3, limit: { max: 4, stale: false }, system: plain.system });
  });
  it("says when a limit no longer matches the runner size or the node", () => {
    expect(snap({ limits: [limit(4, 2)] }).nodes[0].limit).toEqual({ max: 4, stale: true });
    expect(snap({ limits: [limit(4, 3, "250m")] }).nodes[0].limit).toEqual({ max: 4, stale: true });
  });
  it("lists limits of nodes that are gone", () => expect(snap({ limits: [limit(4, 3, "500m", "node-z")] }).leftoverLimits).toEqual(["node-z"]));
  it("has no space on a paused node", () => {
    const node = { ...raw().nodes[0], spec: { unschedulable: true } };
    expect(snap({ nodes: [node] }).nodes[0]).toMatchObject({ paused: true, fits: 0, total: 7 });
  });
});
