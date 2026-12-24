/** Pure: Kubernetes and ARC objects → what the AKS runners page shows. */
import { labelErrors, scopeFromRunnerUrl } from "@/lib/runner/fleet-plan";
import { LIMIT_ANNOTATION, LIMIT_LABEL, heldSpaces, type LimitDeployment, type Taint } from "./node-limit";
import { cpuToMilli, memoryToBytes } from "./quantity";
import { POOL_LABEL, readSettings } from "./runner-settings";
import type {
  AksCluster,
  ArcNode,
  ArcRunner,
  ArcRunnerSet,
  ArcRunnerState,
  ArcSetupStep,
  ArcSnapshot,
  Resources,
  SharedLabel,
} from "./types";

export { cpuToMilli, memoryToBytes };
export const MAX_LIMIT = 50;
/** Limits a paused set goes back to, as "min,max". */
export const PAUSED_ANNOTATION = "flightdeck.dev/paused-limits";
/** On the saved copy of a set that is being registered again; the value is the set's name. */
export const RELABEL_LABEL = "flightdeck.dev/relabel";
const SCALE_SET_ID = "runner-scale-set-id";
/** ARC writes these when it registers a set. Kept, they would point the new set at the old registration. */
const REGISTRATION_ANNOTATIONS = [SCALE_SET_ID, "actions.github.com/runner-scale-set-name", "actions.github.com/runner-group-name"];
/** GitHub gives these to every Linux runner, so sharing them says nothing. */
const COMMON_LABELS = new Set(["self-hosted", "linux", "x64", "arm64"]);

interface Meta {
  name: string;
  namespace?: string;
  resourceVersion?: string;
  annotations?: Record<string, string>;
  labels?: Record<string, string>;
  deletionTimestamp?: string;
}

interface Container {
  resources?: { requests?: Record<string, string | undefined>; limits?: Record<string, string | undefined> };
}

/** With `restartPolicy` "Always" it runs for as long as the pod does, as Docker does beside a runner. */
type InitContainer = Container & { restartPolicy?: string };

interface PodTemplate {
  metadata?: { annotations?: Record<string, string>; labels?: Record<string, string> };
  spec?: {
    containers?: (Container & { name?: string; image?: string; imagePullPolicy?: string })[];
    initContainers?: InitContainer[];
    nodeSelector?: Record<string, string>;
    tolerations?: { key?: string; operator?: string; value?: string; effect?: string }[];
    topologySpreadConstraints?: { topologyKey?: string }[];
  };
}

export interface KubeNode {
  metadata: Meta;
  spec?: { unschedulable?: boolean; taints?: Taint[]; providerID?: string };
  status: { allocatable: { cpu: string; memory: string }; conditions?: { type: string; status: string }[] };
}

export interface KubePod {
  metadata: Meta;
  spec: { nodeName?: string; containers: Container[]; initContainers?: InitContainer[] };
  status: { phase?: string; startTime?: string; conditions?: { type: string; status: string; message?: string }[] };
}

export interface KubeMetric {
  metadata: Meta;
  usage: { cpu: string; memory: string };
}

export interface KubeRunnerSet {
  apiVersion?: string;
  kind?: string;
  metadata: Meta;
  spec: {
    githubConfigUrl?: string;
    githubConfigSecret?: string;
    runnerScaleSetName?: string;
    runnerScaleSetLabels?: string[];
    minRunners?: number;
    maxRunners?: number;
    template?: PodTemplate;
  };
}

export interface KubeRunner {
  metadata: Meta;
  status?: {
    ready?: boolean;
    phase?: string;
    reason?: string;
    message?: string;
    jobId?: string;
    jobRequestId?: number;
    jobRepositoryName?: string;
    jobDisplayName?: string;
    workflowRunId?: number;
  };
}

export interface KubeListener {
  metadata: Meta;
  spec: { autoscalingRunnerSetName?: string; autoscalingRunnerSetNamespace?: string };
}

export interface KubeDeployment {
  metadata: Meta;
  status?: { readyReplicas?: number };
}

export interface RawCluster {
  nodes: KubeNode[];
  pods: KubePod[];
  metrics: KubeMetric[];
  /** null = ARC's resource types are not installed. */
  arc: { sets: KubeRunnerSet[]; runners: KubeRunner[]; listeners: KubeListener[] } | null;
  controllers: KubeDeployment[];
  /** "namespace/name" of the token secrets that exist. Names only; values are never requested. */
  secrets: string[];
  /** Saved copies of sets that are being registered again with new labels. */
  relabels: { metadata: Meta }[];
  /** Runner limits on single nodes. */
  limits: LimitDeployment[];
  /** Every runner GitHub knows, with custom labels, or why they could not be read. */
  github: { name: string; labels: string[] }[] | { error: string } | null;
}

/** What Kubernetes keeps free for a pod while it runs. Init containers that end before the others start are left out. */
function requested(spec: { containers?: Container[]; initContainers?: InitContainer[] } | undefined): Resources {
  const beside = spec?.initContainers?.filter((c) => c.restartPolicy === "Always") ?? [];
  return [...(spec?.containers ?? []), ...beside].reduce<Resources>(
    (sum, c) => ({
      cpu: sum.cpu + cpuToMilli(c.resources?.requests?.cpu),
      memory: sum.memory + memoryToBytes(c.resources?.requests?.memory),
    }),
    { cpu: 0, memory: 0 },
  );
}

const add = (a: Resources, b: Resources): Resources => ({ cpu: a.cpu + b.cpu, memory: a.memory + b.memory });
const key = (namespace: string | undefined, name: string) => `${namespace ?? ""}/${name}`;
const isTrue = (conditions: { type: string; status: string }[] | undefined, type: string) =>
  conditions?.some((c) => c.type === type && c.status === "True") ?? false;

export function runnerState(r: KubeRunner): ArcRunnerState {
  const s = r.status ?? {};
  if (s.phase === "Failed" || s.phase === "Outdated") return "failed";
  if (s.phase === "Succeeded" || r.metadata.deletionTimestamp) return "finishing";
  // ARC keeps an idle runner in phase Pending; Running means it has a job.
  if (s.phase === "Running" || s.jobId || s.jobRequestId) return "busy";
  return s.ready ? "idle" : "starting";
}

function toRunner(r: KubeRunner, pod: KubePod | undefined): ArcRunner {
  const s = r.status ?? {};
  const state = runnerState(r);
  const unscheduled = pod?.status.conditions?.find((c) => c.type === "PodScheduled" && c.status === "False");
  const failed = s.phase === "Outdated" ? "The runner version is too old for GitHub. Rebuild the runner image." : s.message || s.reason;
  return {
    name: r.metadata.name,
    namespace: r.metadata.namespace ?? "",
    set: r.metadata.labels?.["actions.github.com/scale-set-name"] ?? null,
    state,
    node: pod?.spec.nodeName ?? null,
    startedAt: pod?.status.startTime ?? null,
    job:
      state === "busy"
        ? {
            name: s.jobDisplayName || "Job",
            repo: s.jobRepositoryName || null,
            runUrl:
              s.jobRepositoryName && s.workflowRunId
                ? `https://github.com/${s.jobRepositoryName}/actions/runs/${s.workflowRunId}`
                : null,
          }
        : null,
    reason: state === "failed" ? failed || "It could not start." : (unscheduled?.message ?? null),
  };
}

/** How many `slot`-sized runners fit in what is left; 0 when the slot reserves nothing (it cannot be measured). */
export function fitsIn(free: Resources, slot: Resources): number {
  const by = [slot.cpu > 0 ? free.cpu / slot.cpu : Infinity, slot.memory > 0 ? free.memory / slot.memory : Infinity];
  const n = Math.floor(Math.min(...by));
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

/** The limit saved for a node, and whether the space it holds back still matches the runner size and the node. */
function readLimit(d: LimitDeployment | undefined, total: number, slot: Resources | null): ArcNode["limit"] {
  if (!d) return null;
  const max = Number(d.metadata.annotations?.[LIMIT_ANNOTATION] ?? 0);
  const size = requested(d.spec.template.spec);
  const matches = slot !== null && size.cpu === slot.cpu && size.memory === slot.memory && (d.spec.replicas ?? 1) === heldSpaces(total, max);
  return { max, stale: !matches };
}

function toNode(node: KubeNode, raw: RawCluster, runners: Map<string, ArcRunner>, slot: Resources | null): ArcNode {
  const { name } = node.metadata;
  const here = raw.pods.filter((p) => p.spec.nodeName === name && p.status.phase !== "Succeeded" && p.status.phase !== "Failed");
  const allocatable = { cpu: cpuToMilli(node.status.allocatable.cpu), memory: memoryToBytes(node.status.allocatable.memory) };
  const arcPods = new Set(raw.arc?.listeners.map((l) => key(l.metadata.namespace, l.metadata.name)));
  let system: Resources = { cpu: 0, memory: 0 };
  let reserved: Resources = { cpu: 0, memory: 0 };
  let held = 0;
  const placed: ArcNode["runners"] = [];
  for (const pod of here) {
    const need = requested(pod.spec);
    reserved = add(reserved, need);
    const runner = runners.get(key(pod.metadata.namespace, pod.metadata.name));
    if (runner) placed.push({ ...need, name: runner.name, state: runner.state, label: runner.job?.name ?? runner.name });
    else if (pod.metadata.labels?.[LIMIT_LABEL]) held++;
    else system = add(system, need);
  }
  const usage = raw.metrics.find((m) => m.metadata.name === name)?.usage;
  const ready = isTrue(node.status.conditions, "Ready");
  const paused = node.spec?.unschedulable === true;
  const left = (used: Resources) => ({ cpu: allocatable.cpu - used.cpu, memory: allocatable.memory - used.memory });
  const total = slot ? fitsIn(left(system), slot) : 0;
  return {
    name,
    ready,
    pool: node.metadata.labels?.[POOL_LABEL] ?? null,
    paused,
    runsArc: here.some((p) => arcPods.has(key(p.metadata.namespace, p.metadata.name)) || p.metadata.labels?.["app.kubernetes.io/part-of"] === "gha-rs-controller"),
    allocatable,
    system,
    runners: placed.sort((a, b) => a.name.localeCompare(b.name)),
    used: usage ? { cpu: cpuToMilli(usage.cpu), memory: memoryToBytes(usage.memory) } : null,
    total,
    limit: readLimit(raw.limits.find((d) => d.metadata.labels?.[LIMIT_LABEL] === name), total, slot),
    held,
    fits: ready && !paused && slot ? fitsIn(left(reserved), slot) : 0,
  };
}

/** Who else has which label. Runners in this cluster also show up in GitHub's list, so they are left out. */
function outsideLabels(raw: RawCluster): SharedLabel[] {
  const inCluster = new Set(raw.arc?.runners.map((r) => r.metadata.name));
  const byLabel = new Map<string, string[]>();
  for (const r of Array.isArray(raw.github) ? raw.github : []) {
    if (inCluster.has(r.name)) continue;
    for (const label of new Set(r.labels.map((l) => l.toLowerCase()))) {
      if (!COMMON_LABELS.has(label)) byLabel.set(label, [...(byLabel.get(label) ?? []), r.name]);
    }
  }
  return [...byLabel].map(([label, runners]) => ({ label, runners }));
}

/** The labels in `labels` that runners outside the cluster have too. */
export function sharedWith(outside: SharedLabel[], labels: string[]): SharedLabel[] {
  return labels.flatMap((label) => {
    const match = outside.find((o) => o.label === label.toLowerCase());
    return match ? [{ label, runners: match.runners }] : [];
  });
}

function toSet(set: KubeRunnerSet, raw: RawCluster, outside: SharedLabel[]): ArcRunnerSet {
  const { spec, metadata } = set;
  const name = spec.runnerScaleSetName || metadata.name;
  // ARC always adds the set's name as a label.
  const labels = [...new Set([...(spec.runnerScaleSetLabels ?? []), name])];
  const listener = raw.arc?.listeners.find(
    (l) => l.spec.autoscalingRunnerSetName === metadata.name && l.spec.autoscalingRunnerSetNamespace === metadata.namespace,
  );
  const listenerPod = listener && raw.pods.find((p) => key(p.metadata.namespace, p.metadata.name) === key(listener.metadata.namespace, listener.metadata.name));
  return {
    name: metadata.name,
    namespace: metadata.namespace ?? "",
    labels,
    scope: scopeFromRunnerUrl(spec.githubConfigUrl),
    min: spec.minRunners ?? 0,
    max: spec.maxRunners ?? null,
    paused: metadata.annotations?.[PAUSED_ANNOTATION] !== undefined,
    registered: isRegistered(set),
    listening: isTrue(listenerPod?.status.conditions, "Ready"),
    request: requested(spec.template?.spec),
    settings: readSettings(set),
    sharedLabels: sharedWith(outside, labels),
  };
}

function setupSteps(cluster: AksCluster, raw: RawCluster | null, sets: ArcRunnerSet[]): ArcSetupStep[] {
  const controller = raw?.controllers.some((d) => (d.status?.readyReplicas ?? 0) > 0) ?? false;
  const missing = raw?.arc?.sets.find((s) => !raw.secrets.includes(key(s.metadata.namespace, s.spec.githubConfigSecret ?? "")));
  const token = sets.length > 0 && !missing;
  const quiet = sets.filter((s) => !s.listening);
  return [
    {
      id: "cluster",
      label: "Cluster running",
      done: cluster.running,
      detail: cluster.running ? `Kubernetes ${cluster.version ?? ""}`.trim() : "Start it on the Cluster tab to continue.",
    },
    {
      id: "controller",
      label: "Runner controller installed",
      done: controller,
      detail: controller ? "Ready" : "Install the gha-runner-scale-set-controller Helm chart.",
    },
    {
      id: "set",
      label: "Runner set created",
      done: sets.length > 0,
      detail: sets.length > 0 ? sets.map((s) => s.name).join(", ") : "Install the gha-runner-scale-set Helm chart.",
    },
    {
      id: "token",
      label: "GitHub token stored",
      done: token,
      detail: token
        ? "Found in the cluster. Flightdeck checks that it exists and never reads it."
        : missing
          ? `Add a secret named ${missing.spec.githubConfigSecret} in ${missing.metadata.namespace}.`
          : "Checked once there is a runner set.",
    },
    {
      id: "listening",
      label: "Listening for jobs",
      done: sets.length > 0 && quiet.length === 0,
      detail: sets.length === 0 ? "Starts by itself after the steps above." : quiet.length ? `${quiet.map((s) => s.name).join(", ")} is not connected to GitHub yet.` : "Connected to GitHub",
    },
  ];
}

export function buildSnapshot(cluster: AksCluster, raw: RawCluster | null, collectedAt: string): ArcSnapshot {
  const pods = new Map(raw?.pods.map((p) => [key(p.metadata.namespace, p.metadata.name), p]));
  const runners = (raw?.arc?.runners ?? []).map((r) => toRunner(r, pods.get(key(r.metadata.namespace, r.metadata.name))));
  const byKey = new Map(runners.map((r) => [key(r.namespace, r.name), r]));
  const outside = raw ? outsideLabels(raw) : [];
  const sets = raw ? (raw.arc?.sets ?? []).map((s) => toSet(s, raw, outside)) : [];
  const measured = sets.find((s) => !s.paused && s.request.cpu > 0) ?? sets.find((s) => s.request.cpu > 0);
  const slot = measured ? { set: measured.name, request: measured.request } : null;
  const order: ArcRunnerState[] = ["failed", "busy", "starting", "idle", "finishing"];
  return {
    cluster,
    steps: setupSteps(cluster, raw, sets),
    nodes: raw ? raw.nodes.map((n) => toNode(n, raw, byKey, slot?.request ?? null)).sort((a, b) => a.name.localeCompare(b.name)) : [],
    sets,
    runners: runners.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.name.localeCompare(b.name)),
    slot,
    outsideLabels: outside,
    leftoverLimits: (raw?.limits ?? []).flatMap((d) => {
      const node = d.metadata.labels?.[LIMIT_LABEL];
      return node && !raw?.nodes.some((n) => n.metadata.name === node) ? [node] : [];
    }),
    relabelling: (raw?.relabels ?? []).map((c) => ({ namespace: c.metadata.namespace ?? "", set: c.metadata.labels?.[RELABEL_LABEL] ?? "" })),
    githubError: raw?.github && !Array.isArray(raw.github) ? raw.github.error : null,
    collectedAt,
  };
}

export function limitsError(min: number, max: number): string | null {
  if (![min, max].every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_LIMIT)) return `Use whole numbers from 0 to ${MAX_LIMIT}.`;
  return min > max ? "Runners kept ready cannot be more than the most that can run." : null;
}

type Patch = { metadata?: { annotations: Record<string, string | null> }; spec: { minRunners: number; maxRunners: number | null } };

/** New limits also end a pause: what you typed is what applies. */
export function limitsPatch(min: number, max: number): Patch {
  return { metadata: { annotations: { [PAUSED_ANNOTATION]: null } }, spec: { minRunners: min, maxRunners: max } };
}

export function pausePatch(set: Pick<ArcRunnerSet, "min" | "max">): Patch {
  return {
    metadata: { annotations: { [PAUSED_ANNOTATION]: `${set.min},${set.max ?? ""}` } },
    spec: { minRunners: 0, maxRunners: 0 },
  };
}

/** Back to the limits saved by `pausePatch`; null when they are missing or damaged. */
export function resumePatch(annotation: string | undefined): Patch | null {
  const m = /^(\d+),(\d*)$/.exec(annotation ?? "");
  if (!m) return null;
  return {
    metadata: { annotations: { [PAUSED_ANNOTATION]: null } },
    spec: { minRunners: Number(m[1]), maxRunners: m[2] ? Number(m[2]) : null },
  };
}

export const isRegistered = (set: KubeRunnerSet) => set.metadata.annotations?.[SCALE_SET_ID] !== undefined;

/**
 * Why a set cannot take these labels now, or null. GitHub fixes a set's labels when it is registered, so new labels
 * mean removing the set and adding it again, and removing it would kill a running job.
 */
export function relabelError(set: Pick<ArcRunnerSet, "registered" | "paused">, runners: ArcRunnerState[], labels: string[]): string | null {
  const invalid = labelErrors(labels);
  if (invalid.length) return invalid.join(" ");
  if (set.registered && !set.paused) return "Pause this set first. New labels mean registering it with GitHub again, and that would stop running jobs.";
  const active = runners.filter((s) => s !== "failed" && s !== "finishing").length;
  return active ? `Wait for ${active} ${active === 1 ? "runner" : "runners"} to finish first.` : null;
}

/** The same set with new labels, ready to be created again. Limits, pause and Helm ownership stay. */
export function relabelledSet(set: KubeRunnerSet, labels: string[]): KubeRunnerSet {
  const { name, namespace, labels: own, annotations = {} } = set.metadata;
  return {
    apiVersion: set.apiVersion,
    kind: set.kind,
    metadata: {
      name,
      namespace,
      labels: own,
      annotations: Object.fromEntries(Object.entries(annotations).filter(([k]) => !REGISTRATION_ANNOTATIONS.includes(k))),
    },
    spec: { ...set.spec, runnerScaleSetLabels: labels },
  };
}
