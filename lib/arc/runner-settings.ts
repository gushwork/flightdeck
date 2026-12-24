/** Pure: what each runner of a set gets (size, image, which nodes), read from and written to its ARC template. */
import type { KubeRunnerSet } from "./parse";
import { cpuToMilli, memoryToBytes } from "./quantity";
import type { AksPool, ArcNode, RunnerSettings } from "./types";

const MI = 2 ** 20;
export const POOL_LABEL = "kubernetes.azure.com/agentpool";
const KEEP_NODE = "cluster-autoscaler.kubernetes.io/safe-to-evict";
const HOSTNAME = "kubernetes.io/hostname";
const IMAGE_RE = /^[a-z0-9][A-Za-z0-9._:/@-]{0,254}$/;

interface Toleration {
  key?: string;
  operator?: string;
  value?: string;
  effect?: string;
}

type Template = NonNullable<KubeRunnerSet["spec"]["template"]>;

const runnerContainer = (set: KubeRunnerSet) => set.spec.template?.spec?.containers?.find((c) => c.name === "runner");
const toMi = (text: string | undefined) => Math.round(memoryToBytes(text) / MI);

export function readSettings(set: KubeRunnerSet): RunnerSettings {
  const { metadata, spec } = set.spec.template ?? {};
  const container = runnerContainer(set);
  const { requests = {}, limits = {} } = container?.resources ?? {};
  return {
    cpuRequest: cpuToMilli(requests.cpu),
    cpuLimit: limits.cpu ? cpuToMilli(limits.cpu) : null,
    memoryRequest: toMi(requests.memory),
    memoryLimit: limits.memory ? toMi(limits.memory) : null,
    image: container?.image ?? "",
    pullPolicy: container?.imagePullPolicy === "Always" ? "Always" : "IfNotPresent",
    pool: spec?.nodeSelector?.[POOL_LABEL] ?? null,
    spread: spec?.topologySpreadConstraints?.some((c) => c.topologyKey === HOSTNAME) ?? false,
    keepNode: metadata?.annotations?.[KEEP_NODE] === "false",
  };
}

const gb = (mi: number) => `${Number((mi / 1024).toFixed(1))} GB`;
const vcpu = (milli: number) => `${Number((milli / 1000).toFixed(2))} vCPU`;

/** Why these settings cannot be used, or null. Catches sizes no node can hold, because their jobs would wait forever. */
export function settingsError(next: RunnerSettings, nodes: ArcNode[], pools: AksPool[]): string | null {
  const { cpuRequest, cpuLimit, memoryRequest, memoryLimit } = next;
  const whole = (n: number | null) => n === null || Number.isInteger(n);
  if (![cpuRequest, cpuLimit, memoryRequest, memoryLimit].every(whole)) return "Use numbers for CPU and memory.";
  if (cpuRequest < 100) return "Reserve at least 0.1 vCPU.";
  if (memoryRequest < 256) return "Reserve at least 0.25 GB of memory.";
  if (cpuLimit !== null && cpuLimit < cpuRequest) return "The most CPU cannot be less than what is reserved.";
  if (memoryLimit !== null && memoryLimit < memoryRequest) return "The most memory cannot be less than what is reserved.";
  if (!IMAGE_RE.test(next.image)) return "That is not a valid image name.";
  if (next.pool !== null && !pools.some((p) => p.name === next.pool)) return `There is no node pool named ${next.pool}.`;
  const usable = nodes.filter((n) => next.pool === null || n.pool === next.pool);
  if (!usable.length) return null;
  const roomy = usable.some((n) => n.allocatable.cpu - n.system.cpu >= cpuRequest && n.allocatable.memory - n.system.memory >= memoryRequest * MI);
  if (!roomy) return `No node has ${vcpu(cpuRequest)} and ${gb(memoryRequest)} left after the cluster's own services, so a runner this size would never start.`;
  const cpu = Math.max(...usable.map((n) => n.allocatable.cpu));
  const memory = Math.floor(Math.max(...usable.map((n) => n.allocatable.memory)) / MI);
  if ((cpuLimit ?? 0) > cpu) return `The largest node has ${vcpu(cpu)}. Set the most CPU to that or less.`;
  return (memoryLimit ?? 0) > memory ? `The largest node has ${gb(memory)} of memory. Set the most memory to that or less.` : null;
}

const cpuText = (milli: number) => (milli % 1000 ? `${milli}m` : String(milli / 1000));
const memoryText = (mi: number) => (mi % 1024 ? `${mi}Mi` : `${mi / 1024}Gi`);

/** "key=value:Effect" → what a runner needs to be allowed on that pool. */
function tolerationFor(taint: string): Toleration {
  const [pair, effect] = taint.split(":");
  const [key, value = ""] = pair.split("=");
  return { key, operator: "Equal", value, effect };
}

const same = (a: Toleration, b: Toleration) => a.key === b.key && (a.value ?? "") === b.value && a.effect === b.effect;

/**
 * A merge patch for the set. Lists are replaced whole, so everything Flightdeck does not manage is copied over, and the
 * resource version makes the cluster refuse it if the set changed in between.
 */
export function settingsPatch(set: KubeRunnerSet, next: RunnerSettings, pools: AksPool[]): unknown {
  const now = readSettings(set);
  const spec: NonNullable<Template["spec"]> = set.spec.template?.spec ?? {};
  if (!runnerContainer(set)) throw new Error("This set has no container named runner, so it can only be changed with Helm.");
  const containers = spec.containers?.map((c) => {
    if (c.name !== "runner") return c;
    const limits: Record<string, string | undefined> = { ...c.resources?.limits, cpu: undefined, memory: undefined };
    if (next.cpuLimit !== null) limits.cpu = cpuText(next.cpuLimit);
    if (next.memoryLimit !== null) limits.memory = memoryText(next.memoryLimit);
    return {
      ...c,
      image: next.image,
      imagePullPolicy: next.pullPolicy,
      resources: { ...c.resources, requests: { ...c.resources?.requests, cpu: cpuText(next.cpuRequest), memory: memoryText(next.memoryRequest) }, limits },
    };
  });
  const patch: Record<string, unknown> = { containers };
  if (next.pool !== now.pool) {
    const poolTolerations = (name: string | null) => (pools.find((p) => p.name === name)?.taints ?? []).map(tolerationFor);
    const old = poolTolerations(now.pool);
    const kept = (spec.tolerations ?? []).filter((t) => !old.some((o) => same(t, o)));
    const tolerations = [...kept, ...poolTolerations(next.pool)];
    patch.nodeSelector = { [POOL_LABEL]: next.pool };
    patch.tolerations = tolerations.length ? tolerations : null;
  }
  if (next.spread !== now.spread) {
    const others = (spec.topologySpreadConstraints ?? []).filter((c) => c.topologyKey !== HOSTNAME);
    const ours = {
      maxSkew: 1,
      topologyKey: HOSTNAME,
      // A preference: a full or paused node must not make jobs wait.
      whenUnsatisfiable: "ScheduleAnyway",
      labelSelector: { matchLabels: { "actions.github.com/scale-set-name": set.metadata.name } },
    };
    const all = next.spread ? [...others, ours] : others;
    patch.topologySpreadConstraints = all.length ? all : null;
  }
  return {
    metadata: { resourceVersion: set.metadata.resourceVersion },
    spec: {
      template: {
        ...(next.keepNode !== now.keepNode && { metadata: { annotations: { [KEEP_NODE]: next.keepNode ? "false" : null } } }),
        spec: patch,
      },
    },
  };
}
