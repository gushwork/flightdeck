import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runArcAction } from "./control";

type Obj = { metadata: { name: string; annotations?: Record<string, string>; resourceVersion?: string; deletionTimestamp?: string }; [k: string]: unknown };

const fake = vi.hoisted(() => ({ store: new Map<string, unknown>(), calls: [] as string[], runners: [] as unknown[], onDelete: null as null | (() => void) }));

vi.mock("./kube", () => {
  class KubeError extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  }
  const kube = async (_t: unknown, path: string, o: { method?: string; body?: { metadata: { name: string } } } = {}) => {
    const method = o.method ?? "GET";
    if (method !== "GET") fake.calls.push(`${method} ${path.split("/").slice(-2).join("/")}`);
    if (path.includes("/ephemeralrunners?")) return { items: fake.runners };
    if (method === "APPLY") return void fake.store.set(path.split("?")[0], o.body);
    if (method === "POST") return void fake.store.set(`${path}/${o.body!.metadata.name}`, o.body);
    if (!fake.store.has(path)) throw new KubeError(404, "not found");
    if (method === "DELETE") {
      if (path.includes("autoscalingrunnersets") && fake.onDelete) return fake.onDelete();
      return void fake.store.delete(path);
    }
    return fake.store.get(path);
  };
  return {
    KubeError,
    kube,
    kubeOrNull: (t: unknown, path: string) => kube(t, path).catch((e: unknown) => (e instanceof KubeError && e.status === 404 ? null : Promise.reject(e))),
    describeCluster: vi.fn(),
  };
});

const { KubeError } = await import("./kube");
const target = { resourceGroup: "rg", cluster: "c" };
const SET = "/apis/actions.github.com/v1alpha1/namespaces/ns/autoscalingrunnersets/cron";
const COPY = "/api/v1/namespaces/ns/configmaps/flightdeck-relabel-cron";
const live = () => fake.store.get(SET) as (Obj & { spec: { runnerScaleSetLabels: string[] } }) | undefined;
const relabel = () => runArcAction(target, { action: "set-labels", namespace: "ns", set: "cron", labels: ["scheduled"] });

describe("changing labels", () => {
  beforeEach(() => {
    fake.store.clear();
    fake.calls.length = 0;
    fake.runners = [];
    fake.onDelete = null;
    fake.store.set(SET, {
      apiVersion: "actions.github.com/v1alpha1", kind: "AutoscalingRunnerSet",
      metadata: { name: "cron", namespace: "ns", resourceVersion: "5", labels: { "app.kubernetes.io/managed-by": "Helm" }, annotations: { "runner-scale-set-id": "7", "flightdeck.dev/paused-limits": "1,6" } },
      spec: { runnerScaleSetLabels: ["old"], minRunners: 0, maxRunners: 0 },
    });
  });
  afterEach(() => vi.useRealTimers());

  it("saves a copy, removes the set, creates it again and only then drops the copy", async () => {
    await relabel();
    expect(fake.calls).toEqual(["POST ns/configmaps", "DELETE autoscalingrunnersets/cron", "APPLY autoscalingrunnersets/cron?fieldManager=helm", "DELETE configmaps/flightdeck-relabel-cron"]);
    expect(live()?.spec.runnerScaleSetLabels).toEqual(["scheduled"]);
    expect(live()?.metadata.annotations).toEqual({ "flightdeck.dev/paused-limits": "1,6" });
  });
  it("touches nothing while a job is running", async () => {
    fake.runners = [{ metadata: { name: "r" }, status: { phase: "Running", jobId: "1" } }];
    await expect(relabel()).rejects.toThrow(/Wait for 1 runner/);
    expect(fake.calls).toEqual([]);
  });
  it("touches nothing while the set can still take jobs", async () => {
    delete live()!.metadata.annotations!["flightdeck.dev/paused-limits"];
    await expect(relabel()).rejects.toThrow(/Pause/);
    expect(fake.calls).toEqual([]);
  });
  it("leaves the set alone when it changed after the checks", async () => {
    fake.onDelete = () => { throw new KubeError(409, "conflict"); };
    await expect(relabel()).rejects.toThrow(/Try again/);
    expect(live()?.spec.runnerScaleSetLabels).toEqual(["old"]);
    expect(fake.store.has(COPY)).toBe(false);
  });
  it("keeps the copy when the connection drops during removal, and Finish puts the set back", async () => {
    fake.onDelete = () => { fake.store.delete(SET); throw new Error("socket hang up"); };
    await expect(relabel()).rejects.toThrow(/hang up/);
    expect(live()).toBeUndefined();
    expect(fake.store.has(COPY)).toBe(true);
    await runArcAction(target, { action: "finish-labels", namespace: "ns", set: "cron" });
    expect(live()?.spec.runnerScaleSetLabels).toEqual(["scheduled"]);
    expect(fake.store.has(COPY)).toBe(false);
  });
  it("gives up waiting but keeps the copy when GitHub is slow to release the set", async () => {
    vi.useFakeTimers();
    fake.onDelete = () => { live()!.metadata.deletionTimestamp = "2026-12-23T10:00:00Z"; };
    const result = expect(relabel()).rejects.toThrow(/choose Finish/);
    await vi.advanceTimersByTimeAsync(70_000);
    await result;
    expect(fake.store.has(COPY)).toBe(true);
  });
});
