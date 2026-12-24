/** Client-safe DTOs for GitHub runners on AKS (Actions Runner Controller). Separate from the runner VMs in lib/runner. */
import type { RunnerJob } from "@/lib/runner/types";

export interface AksTarget {
  resourceGroup: string;
  cluster: string;
}

export interface AksClusterOption extends AksTarget {
  location: string;
}

export interface AksConfigView {
  target: AksTarget | null;
  source: "settings" | "env" | null;
}

export type ArcRunnerState = "starting" | "idle" | "busy" | "finishing" | "failed";

export interface ArcJob {
  name: string;
  repo: string | null;
  runUrl: string | null;
}

export interface ArcRunner {
  name: string;
  namespace: string;
  /** Runner set it belongs to. */
  set: string | null;
  state: ArcRunnerState;
  node: string | null;
  /** When its container started; ARC does not record when the job did. */
  startedAt: string | null;
  job: ArcJob | null;
  /** Why it failed or is stuck. */
  reason: string | null;
}

/** What a pod reserves: CPU in thousandths of a vCPU, memory in bytes. */
export interface Resources {
  cpu: number;
  memory: number;
}

export interface ArcNodeRunner extends Resources {
  name: string;
  state: ArcRunnerState;
  label: string;
}

export interface ArcNode {
  name: string;
  ready: boolean;
  pool: string | null;
  /** Takes no new runners (cordoned in Kubernetes). */
  paused: boolean;
  /** Runs ARC's controller or a listener, so new jobs wait while it restarts. */
  runsArc: boolean;
  /** How many runners of `ArcSnapshot.slot` an empty node holds. */
  total: number;
  /** Most runners allowed here, or null. `stale` = the space held back no longer matches it. */
  limit: { max: number; stale: boolean } | null;
  /** Runner-sized spaces held back by the limit. */
  held: number;
  /** What Kubernetes can hand out to pods on this node. */
  allocatable: Resources;
  /** Reserved by everything that is not a runner (Kubernetes, ARC's controller and listeners). */
  system: Resources;
  runners: ArcNodeRunner[];
  /** Measured use, when the metrics API answers. */
  used: Resources | null;
  /** How many more runners of `ArcSnapshot.slot` fit here. */
  fits: number;
}

export interface SharedLabel {
  label: string;
  /** GitHub runners outside this cluster that also have the label. */
  runners: string[];
}

/** What each runner of a set gets. CPU in thousandths of a vCPU, memory in MiB; a null limit means none. */
export interface RunnerSettings {
  cpuRequest: number;
  cpuLimit: number | null;
  memoryRequest: number;
  memoryLimit: number | null;
  image: string;
  pullPolicy: PullPolicy;
  /** Only use this node pool; null = any. */
  pool: string | null;
  /** Prefer the node with the fewest runners. */
  spread: boolean;
  /** Autoscaling must not remove a node while a runner is on it. */
  keepNode: boolean;
}

export type PullPolicy = "Always" | "IfNotPresent";

export interface ArcRunnerSet {
  name: string;
  namespace: string;
  labels: string[];
  scope: string | null;
  min: number;
  /** null = no limit. */
  max: number | null;
  paused: boolean;
  /** GitHub knows this set, so its labels are fixed until it is registered again. */
  registered: boolean;
  /** Its listener is running, so GitHub can send it jobs. */
  listening: boolean;
  request: Resources;
  settings: RunnerSettings;
  sharedLabels: SharedLabel[];
}

export interface ArcSetupStep {
  id: "cluster" | "controller" | "set" | "token" | "listening";
  label: string;
  done: boolean;
  detail: string;
}

export interface AksCluster extends AksTarget {
  location: string;
  version: string | null;
  /** Azure's provisioning state, for example Succeeded or Updating. */
  provisioning: string;
  running: boolean;
  nodeSize: string | null;
  /** Azure's price tier for the control plane: Free, Standard or Premium. */
  tier: string;
  /** Automatic Kubernetes updates: none, patch, stable, rapid or node-image. */
  upgradeChannel: string;
  /** Automatic node image updates: None, Unmanaged, SecurityPatch or NodeImage. */
  nodeOsChannel: string;
  autoscaler: AutoscalerProfile;
  pools: AksPool[];
}

export interface AutoscalerProfile {
  /** Minutes a node must be mostly empty before it is removed. */
  unneededMinutes: number;
  /** Minutes to wait after adding a node before removing any. */
  afterAddMinutes: number;
  /** Below this share of reserved CPU or memory, a node counts as mostly empty. */
  threshold: number;
}

export interface AksPool {
  name: string;
  /** System pools also run Kubernetes' own services; a cluster needs at least one. */
  mode: string;
  size: string;
  count: number;
  autoscale: { min: number; max: number } | null;
  spot: boolean;
  maxPods: number | null;
  diskGb: number | null;
  labels: Record<string, string>;
  /** "key=value:Effect" */
  taints: string[];
  version: string | null;
  image: string | null;
  provisioning: string;
  maxSurge: string | null;
  drainMinutes: number | null;
}

export interface MaintenanceWindow {
  day: string;
  /** "HH:mm" at `utcOffset`. */
  start: string;
  hours: number;
  /** "+05:30" */
  utcOffset: string;
}

/** Slower Azure reads, asked for only when the cluster settings are open. */
export interface AksDetails {
  /** Kubernetes versions this cluster can move to. */
  upgrades: string[];
  window: MaintenanceWindow | null;
}

export interface VmPrice {
  /** US dollars an hour, Linux, list price. */
  regular: number | null;
  spot: number | null;
}

export interface ArcSnapshot {
  cluster: AksCluster;
  steps: ArcSetupStep[];
  nodes: ArcNode[];
  sets: ArcRunnerSet[];
  runners: ArcRunner[];
  /** Runner set the free space on each node is measured in, or null when there is none. */
  slot: { set: string; request: Resources } | null;
  /** Labels on runners outside this cluster, except the ones every runner has. */
  outsideLabels: SharedLabel[];
  /** Nodes that are gone but still have a saved runner limit. */
  leftoverLimits: string[];
  /** Sets removed for a label change and not put back yet. */
  relabelling: { namespace: string; set: string }[];
  /** GitHub could not be read, so shared labels are unknown. */
  githubError: string | null;
  collectedAt: string;
}

/** A job that ran on AKS. Its `id` is its runner's name, because each runner takes one job. */
export interface ArcLoggedJob extends RunnerJob {
  /** GitHub's number for the job, once it has ended and its log can be read. */
  logId: number | null;
  /** The result will not change any more, so GitHub is not asked again. */
  final: boolean;
}

export interface ArcJobsView {
  /** Newest first. */
  jobs: ArcLoggedJob[];
  /** Why new jobs could not be read. */
  clusterError: string | null;
  /** Why results could not be read. */
  githubError: string | null;
}

export type ArcAction =
  | { action: "set-limits"; namespace: string; set: string; min: number; max: number }
  | { action: "set-labels"; namespace: string; set: string; labels: string[] }
  | { action: "pause" | "resume" | "finish-labels"; namespace: string; set: string }
  | { action: "remove-failed"; namespace: string; runner: string };

export interface NewPool {
  name: string;
  size: string;
  mode: "User" | "System";
  count: number;
  autoscale: { min: number; max: number } | null;
  spot: boolean;
  os: "AzureLinux" | "Ubuntu";
  /** null = Azure's default. */
  diskGb: number | null;
  labels: Record<string, string>;
  taints: string[];
}

/** Changes to nodes, node pools, the cluster and what each runner gets. */
export type ManageAction =
  | { action: "set-runner"; namespace: string; set: string; settings: RunnerSettings }
  | { action: "pause-node" | "resume-node" | "restart-node" | "remove-node" | "clear-limit"; node: string }
  | { action: "set-limit"; node: string; max: number }
  | { action: "scale-pool"; pool: string; count: number }
  | { action: "autoscale-pool"; pool: string; min: number; max: number }
  | { action: "autoscale-off" | "update-image" | "delete-pool"; pool: string }
  | { action: "configure-pool"; pool: string; labels: Record<string, string>; taints: string[]; maxSurge: string; drainMinutes: number }
  | ({ action: "add-pool" } & NewPool)
  | { action: "stop" | "start" | "clear-window" }
  | { action: "upgrade"; version: string }
  | { action: "set-updates"; upgradeChannel: string; nodeOsChannel: string }
  | { action: "set-tier"; tier: string }
  | ({ action: "set-autoscaler" } & AutoscalerProfile)
  | ({ action: "set-window" } & MaintenanceWindow);
