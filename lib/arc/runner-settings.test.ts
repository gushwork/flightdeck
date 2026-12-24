import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { helmValues } from "./helm-values";
import { LIMIT_LABEL, heldSpaces, limitError, limitObjects } from "./node-limit";
import type { KubeRunnerSet } from "./parse";
import { pickPrices } from "./price";
import { readSettings, settingsError, settingsPatch } from "./runner-settings";
import type { AksPool, ArcNode, RunnerSettings } from "./types";

const GI = 2 ** 30;
const live: KubeRunnerSet = {
  metadata: { name: "cron", namespace: "ns", resourceVersion: "7", annotations: { "flightdeck.dev/paused-limits": "1,6" } },
  spec: {
    githubConfigUrl: "https://github.com/acme", githubConfigSecret: "token", runnerScaleSetLabels: ["nightly"], minRunners: 0, maxRunners: 0,
    template: {
      spec: {
        restartPolicy: "Never", serviceAccountName: "cron-gha-rs-no-permission",
        containers: [
          { name: "helper", image: "helper:1" },
          { name: "runner", image: "acme/runner:1", imagePullPolicy: "Always", command: ["run.sh"], env: [{ name: "A", value: "1" }], resources: { requests: { cpu: "500m", memory: "1Gi", "ephemeral-storage": "5Gi" }, limits: { cpu: "2", memory: "8Gi" } } },
        ],
        tolerations: [{ key: "mine", operator: "Exists" }],
      } as NonNullable<KubeRunnerSet["spec"]["template"]>["spec"],
    },
  },
};
const now = readSettings(live);
const pools = [{ name: "heavy", taints: ["runners=heavy:NoSchedule"] }, { name: "main", taints: [] }] as unknown as AksPool[];
type Patched = { metadata: { resourceVersion: string }; spec: { template: { metadata?: { annotations: Record<string, string | null> }; spec: Record<string, unknown> & { containers: Record<string, unknown>[] } } } };
const patch = (o: Partial<RunnerSettings>, set = live) => JSON.parse(JSON.stringify(settingsPatch(set, { ...now, ...o }, pools))) as Patched;

describe("runner settings", () => {
  it("reads what each runner gets", () => {
    expect(now).toEqual({ cpuRequest: 500, cpuLimit: 2000, memoryRequest: 1024, memoryLimit: 8192, image: "acme/runner:1", pullPolicy: "Always", pool: null, spread: false, keepNode: false });
  });
  it("changes only what it manages, and refuses to overwrite a newer set", () => {
    const p = patch({ memoryLimit: 6144, cpuLimit: null, memoryRequest: 1536 });
    expect(p.metadata.resourceVersion).toBe("7");
    expect(p.spec.template).not.toHaveProperty("metadata");
    expect(Object.keys(p.spec.template.spec)).toEqual(["containers"]);
    expect(p.spec.template.spec.containers).toEqual([
      { name: "helper", image: "helper:1" },
      { name: "runner", image: "acme/runner:1", imagePullPolicy: "Always", command: ["run.sh"], env: [{ name: "A", value: "1" }], resources: { requests: { cpu: "500m", memory: "1536Mi", "ephemeral-storage": "5Gi" }, limits: { memory: "6Gi" } } },
    ]);
  });
  it("gives permission for a chosen pool's taints and takes it back afterwards", () => {
    const p = patch({ pool: "heavy" }).spec.template.spec;
    expect(p.nodeSelector).toEqual({ "kubernetes.azure.com/agentpool": "heavy" });
    expect(p.tolerations).toEqual([{ key: "mine", operator: "Exists" }, { key: "runners", operator: "Equal", value: "heavy", effect: "NoSchedule" }]);
    const moved = structuredClone(live);
    Object.assign(moved.spec.template!.spec!, { nodeSelector: p.nodeSelector, tolerations: p.tolerations });
    const back = settingsPatch(moved, { ...readSettings(moved), pool: null }, pools) as Patched;
    expect(back.spec.template.spec).toMatchObject({ nodeSelector: { "kubernetes.azure.com/agentpool": null }, tolerations: [{ key: "mine", operator: "Exists" }] });
  });
  it("turns spreading and node protection on and off", () => {
    const on = patch({ spread: true, keepNode: true }).spec.template;
    expect(on.metadata?.annotations).toEqual({ "cluster-autoscaler.kubernetes.io/safe-to-evict": "false" });
    const merged = structuredClone(live);
    Object.assign(merged.spec.template!, { metadata: on.metadata });
    Object.assign(merged.spec.template!.spec!, { topologySpreadConstraints: on.spec.topologySpreadConstraints });
    expect(readSettings(merged)).toEqual({ ...now, spread: true, keepNode: true });
    const off = (settingsPatch(merged, now, pools) as Patched).spec.template;
    expect(off).toMatchObject({ metadata: { annotations: { "cluster-autoscaler.kubernetes.io/safe-to-evict": null } }, spec: { topologySpreadConstraints: null } });
  });
  it("refuses a size that no node can hold", () => {
    const nodes = [{ pool: "main", allocatable: { cpu: 3860, memory: 11 * GI }, system: { cpu: 500, memory: GI } }] as ArcNode[];
    const check = (o: Partial<RunnerSettings>) => settingsError({ ...now, ...o }, nodes, pools);
    expect(check({})).toBeNull();
    expect(check({ memoryRequest: 10241, memoryLimit: null })).toMatch(/would never start/);
    expect(check({ memoryLimit: 12 * 1024 })).toMatch(/largest node has 11 GB/);
    expect(check({ memoryLimit: 512 })).toMatch(/less than what is reserved/);
    expect(check({ cpuRequest: NaN })).toMatch(/Use numbers/);
    expect(check({ image: "bad image" })).toMatch(/image/);
    expect(check({ image: "--flag" })).toMatch(/image/);
    expect(check({ pool: "gone" })).toMatch(/no node pool/);
    // An empty pool can still get a node that is large enough.
    expect(check({ pool: "heavy", memoryRequest: 20 * 1024, memoryLimit: null })).toBeNull();
  });
});

describe("Helm values", () => {
  it("match the live set, without what the chart adds and with the limits from before a pause", () => {
    const values = parse(helmValues(live)) as Record<string, unknown> & { template: { spec: Record<string, unknown> } };
    expect(values).toMatchObject({ githubConfigSecret: "token", scaleSetLabels: ["nightly"], minRunners: 1, maxRunners: 6 });
    expect(Object.keys(values.template.spec)).toEqual(["containers", "tolerations"]);
  });
});

describe("a limit on one node", () => {
  it("holds back the spaces above the limit", () => expect([heldSpaces(6, 4), heldSpaces(6, 6), heldSpaces(5, 6), heldSpaces(6, 0)]).toEqual([2, 0, 0, 6]));
  it("only takes what the node can hold", () => {
    expect(limitError(0, 6)).toBeNull();
    for (const bad of [7, -1, 1.5, NaN]) expect(limitError(bad, 6)).toMatch(/0 to 6/);
    expect(limitError(1, 0)).toMatch(/runner set first/);
  });
  it("never pushes out a runner, and does not return to a node being emptied", () => {
    const taints = [{ key: "node.kubernetes.io/unschedulable", effect: "NoSchedule" }, { key: "runners", value: "heavy", effect: "NoSchedule" }];
    const [, priority, deployment] = limitObjects({ name: "node-a", taints }, { cpu: 500, memory: GI }, 4, 6).map((o) => o.body);
    expect(priority).toMatchObject({ preemptionPolicy: "Never", globalDefault: false });
    expect(deployment).toMatchObject({
      metadata: { labels: { [LIMIT_LABEL]: "node-a" }, annotations: { "flightdeck.dev/max-runners": "4" } },
      spec: { replicas: 2, template: { spec: { nodeSelector: { "kubernetes.io/hostname": "node-a" }, tolerations: [{ key: "runners", operator: "Exists", effect: "NoSchedule" }], containers: [{ resources: { requests: { cpu: "500m", memory: String(GI) } } }] } } },
    });
  });
});

describe("prices", () => {
  it("uses the Linux price, not Windows or Low Priority", () => {
    const item = (productName: string, skuName: string, retailPrice: number) => ({ productName, skuName, retailPrice, unitOfMeasure: "1 Hour" });
    expect(pickPrices([item("D Windows", "D4", 9), item("D", "D4 Low Priority", 1), item("D", "D4 Spot", 2), item("D", "D4", 5)])).toEqual({ regular: 5, spot: 2 });
    expect(pickPrices([])).toEqual({ regular: null, spot: null });
  });
});
