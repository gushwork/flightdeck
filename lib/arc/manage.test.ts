import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArcSnapshot, ManageAction } from "./types";

const fake = vi.hoisted(() => ({ calls: [] as string[], az: [] as string[], windows: [] as { name: string }[], snapshot: null as unknown, set: null as unknown }));

vi.mock("./kube", () => {
  const kube = async (_t: unknown, path: string, o: { method?: string } = {}) => {
    if (o.method) fake.calls.push(`${o.method} ${path.split("?")[0].split("/").slice(-2).join("/")}`);
    if (path.startsWith("/api/v1/nodes/")) return { spec: { providerID: "azure:///subscriptions/0/resourceGroups/mc/providers/Microsoft.Compute/virtualMachineScaleSets/vmss/virtualMachines/3", taints: [] } };
    return fake.set;
  };
  return {
    kube,
    kubeOrNull: kube,
    forgetCluster: vi.fn(),
    azText: async (args: string[]) => void fake.az.push(args.join(" ")),
    azJson: async () => fake.windows,
  };
});
vi.mock("./control", () => ({
  SNAPSHOT_KEY: "arc-snapshot",
  getArcSnapshot: async () => fake.snapshot,
  objectPath: (kind: string, namespace: string, name: string) => `/x/namespaces/${namespace}/${kind}/${name}`,
}));

const { runManageAction } = await import("./manage");
const run = (a: ManageAction) => runManageAction({ resourceGroup: "rg", cluster: "c" }, a);
const GI = 2 ** 30;
const settings = { cpuRequest: 500, cpuLimit: 2000, memoryRequest: 1024, memoryLimit: 4096, image: "acme/runner:1", pullPolicy: "Always" as const, pool: null, spread: false, keepNode: false };
const node = (name: string, o: object = {}) => ({ name, pool: "main", ready: true, paused: false, total: 6, limit: null, allocatable: { cpu: 3860, memory: 11 * GI }, system: { cpu: 500, memory: GI }, runners: [], ...o });
const runner = (name: string, onNode: string, state: string) => ({ name, namespace: "ns", set: "cron", node: onNode, state });
const snapshot = (o: object = {}) =>
  ({
    cluster: { resourceGroup: "rg", cluster: "c", provisioning: "Succeeded", running: true, pools: [{ name: "main", mode: "System", count: 2, autoscale: null, labels: {}, taints: [], provisioning: "Succeeded" }] },
    nodes: [node("a"), node("b")], runners: [], sets: [{ name: "cron", namespace: "ns", paused: false, settings }], slot: { set: "cron", request: { cpu: 500, memory: GI } }, ...o,
  }) as unknown as ArcSnapshot;

beforeEach(() => {
  fake.calls.length = 0;
  fake.az.length = 0;
  fake.windows = [];
  fake.snapshot = snapshot();
  fake.set = { metadata: { name: "cron", resourceVersion: "1" }, spec: { template: { spec: { containers: [{ name: "runner", image: "acme/runner:1", resources: {} }] } } } };
});

describe("managing the cluster", () => {
  it.each<ManageAction>([{ action: "stop" }, { action: "upgrade", version: "1.37.2" }, { action: "restart-node", node: "a" }, { action: "remove-node", node: "a" }, { action: "update-image", pool: "main" }, { action: "scale-pool", pool: "main", count: 1 }, { action: "scale-pool", pool: "--x", count: 3 }])(
    "a refused $action reaches neither Azure nor the cluster",
    async (a) => {
      await expect(run(a)).rejects.toThrow();
      expect([...fake.az, ...fake.calls]).toEqual([]);
    },
  );
  it("pauses a node before it removes idle runners, and leaves the ones with a job", async () => {
    fake.snapshot = snapshot({ runners: [runner("idle", "a", "idle"), runner("busy", "a", "busy"), runner("other", "b", "idle")] });
    await run({ action: "pause-node", node: "a" });
    expect(fake.calls).toEqual(["PATCH nodes/a", "DELETE ephemeralrunners/idle"]);
  });
  it("restarts and removes a paused, empty node, and clears the limit of a removed one", async () => {
    fake.snapshot = snapshot({ nodes: [node("a", { paused: true }), node("b")] });
    await run({ action: "restart-node", node: "a" });
    await run({ action: "remove-node", node: "a" });
    expect(fake.az).toEqual(["vmss restart -g mc -n vmss --instance-ids 3 --no-wait", "aks nodepool delete-machines -g rg --cluster-name c --name main --machine-names a --no-wait"]);
    expect(fake.calls).toEqual(["DELETE deployments/limit-a"]);
  });
  it("works out the limits again after the runner size changed", async () => {
    fake.snapshot = snapshot({ nodes: [node("a", { limit: { max: 2, stale: true } }), node("b", { limit: { max: 3, stale: false } })] });
    await run({ action: "set-runner", namespace: "ns", set: "cron", settings });
    expect(fake.calls).toEqual(["PATCH autoscalingrunnersets/cron", "APPLY namespaces/flightdeck-limits", "APPLY priorityclasses/flightdeck-runner-limit", "APPLY deployments/limit-a"]);
  });
  it("sets one window for both kinds of update, whether or not they had one", async () => {
    fake.windows = [{ name: "aksManagedAutoUpgradeSchedule" }];
    await run({ action: "set-window", day: "Sunday", start: "03:00", hours: 4, utcOffset: "+05:30" });
    expect(fake.az.map((c) => c.split(" ")[2])).toEqual(["add", "update"]);
    await run({ action: "clear-window" });
    expect(fake.az.slice(2)).toEqual(["aks maintenanceconfiguration delete -g rg --cluster-name c --name aksManagedAutoUpgradeSchedule"]);
  });
});
