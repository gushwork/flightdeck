/**
 * Pure: the rules for changing nodes, node pools and the cluster, and the `az` command for each change. The page and the
 * server share them, so a button is off for the same reason the server would refuse.
 */
import { VM_SIZE_RE } from "@/lib/runner/fleet-plan";
import { limitError } from "./node-limit";
import { settingsError } from "./runner-settings";
import type { AksCluster, AksPool, ArcNode, ArcRunner, ArcRunnerSet, ArcSnapshot, MaintenanceWindow, ManageAction, RunnerSettings } from "./types";

export const MAX_NODES = 50;
export const UPGRADE_CHANNELS = ["none", "patch", "stable", "rapid", "node-image"];
export const NODE_OS_CHANNELS = ["None", "Unmanaged", "SecurityPatch", "NodeImage"];
/** What the page calls each channel. */
export const CHANNEL_TEXT: Record<string, string> = {
  none: "Off",
  patch: "Fixes only",
  stable: "Previous minor version",
  rapid: "Newest version",
  "node-image": "Node images only",
};
export const NODE_OS_TEXT: Record<string, string> = {
  None: "Off",
  Unmanaged: "Left to the system itself",
  SecurityPatch: "Security fixes only",
  NodeImage: "New image every week",
};
export const TIERS = ["Free", "Standard"];
export const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
/** One window for both kinds of automatic update. */
export const WINDOW_NAMES = ["aksManagedNodeOSUpgradeSchedule", "aksManagedAutoUpgradeSchedule"];
/** Azure manages labels and taints with this prefix itself. */
const AZURE_PREFIX = "kubernetes.azure.com/";
const SETTLED = ["Succeeded", "Failed", "Canceled"];

const POOL_RE = /^[a-z][a-z0-9]{0,11}$/;
const NAME_RE = /^[a-z0-9]([a-z0-9.-]{0,61}[a-z0-9])?$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const OFFSET_RE = /^[+-](0\d|1[0-4]):[0-5]\d$/;
const KEY = "(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?/)?[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?";
const VALUE = "(?:[A-Za-z0-9](?:[A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)?";
const KEY_RE = new RegExp(`^${KEY}$`);
const VALUE_RE = new RegExp(`^${VALUE}$`);
const TAINT_RE = new RegExp(`^${KEY}(?:=${VALUE})?:(?:NoSchedule|PreferNoSchedule)$`);
const SURGE_RE = /^(?:[1-9]\d?|100|[1-9]\d?%|100%)$/;

const inRange = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const isAzureOwned = (key: string) => key.startsWith(AZURE_PREFIX);

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNumberOrNull = (v: unknown): v is number | null => v === null || isNumber(v);
const isTextList = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isLabels = (v: unknown): v is Record<string, string> => isObject(v) && Object.values(v).every(isText);
const isAutoscale = (v: unknown): v is { min: number; max: number } | null => v === null || (isObject(v) && isNumber(v.min) && isNumber(v.max));

const isSettings = (v: unknown): v is RunnerSettings =>
  isObject(v) &&
  isNumber(v.cpuRequest) &&
  isNumberOrNull(v.cpuLimit) &&
  isNumber(v.memoryRequest) &&
  isNumberOrNull(v.memoryLimit) &&
  isText(v.image) &&
  (v.pullPolicy === "Always" || v.pullPolicy === "IfNotPresent") &&
  (v.pool === null || isText(v.pool)) &&
  typeof v.spread === "boolean" &&
  typeof v.keepNode === "boolean";

/** The fields each action needs, by name. Anything else in the request is dropped. */
const SHAPES: { [A in ManageAction["action"]]: Record<Exclude<keyof Extract<ManageAction, { action: A }>, "action">, (v: unknown) => boolean> } = {
  "set-runner": { namespace: isText, set: isText, settings: isSettings },
  "pause-node": { node: isText },
  "resume-node": { node: isText },
  "restart-node": { node: isText },
  "remove-node": { node: isText },
  "clear-limit": { node: isText },
  "set-limit": { node: isText, max: isNumber },
  "scale-pool": { pool: isText, count: isNumber },
  "autoscale-pool": { pool: isText, min: isNumber, max: isNumber },
  "autoscale-off": { pool: isText },
  "update-image": { pool: isText },
  "delete-pool": { pool: isText },
  "configure-pool": { pool: isText, labels: isLabels, taints: isTextList, maxSurge: isText, drainMinutes: isNumber },
  "add-pool": {
    name: isText, size: isText, mode: isText, count: isNumber, autoscale: isAutoscale, spot: (v) => typeof v === "boolean",
    os: isText, diskGb: isNumberOrNull, labels: isLabels, taints: isTextList,
  },
  stop: {},
  start: {},
  "clear-window": {},
  upgrade: { version: isText },
  "set-updates": { upgradeChannel: isText, nodeOsChannel: isText },
  "set-tier": { tier: isText },
  "set-autoscaler": { unneededMinutes: isNumber, afterAddMinutes: isNumber, threshold: isNumber },
  "set-window": { day: isText, start: isText, hours: isNumber, utcOffset: isText },
};

export function parseManageAction(body: unknown): ManageAction | null {
  if (!isObject(body) || !isText(body.action) || !Object.hasOwn(SHAPES, body.action)) return null;
  const fields = Object.entries(SHAPES[body.action as ManageAction["action"]]);
  if (!fields.every(([name, ok]) => ok(body[name]))) return null;
  return Object.fromEntries([["action", body.action], ...fields.map(([name]) => [name, body[name]])]) as ManageAction;
}

function labelsError(labels: Record<string, string>, taints: string[]): string | null {
  const label = Object.entries(labels).find(([k, v]) => !KEY_RE.test(k) || !VALUE_RE.test(v) || isAzureOwned(k));
  if (label) return `${label[0]} is not a label you can set. Use name=value.`;
  const taint = taints.find((t) => !TAINT_RE.test(t) || isAzureOwned(t));
  // NoExecute would stop runners that already have a job.
  return taint ? `${taint} is not a taint you can set. Use name=value:NoSchedule or name=value:PreferNoSchedule.` : null;
}

function autoscaleError(mode: string, min: number, max: number): string | null {
  const lowest = mode === "System" ? 1 : 0;
  if (!inRange(min, lowest, MAX_NODES) || !inRange(max, 1, MAX_NODES)) return `Use whole numbers from ${lowest} to ${MAX_NODES}.`;
  return min > max ? "The fewest nodes cannot be more than the most." : null;
}

/** Values that can never work, whatever the cluster is doing. They all end up in `az` arguments or URLs. */
export function inputError(a: ManageAction): string | null {
  if ("node" in a && !NAME_RE.test(a.node)) return "That is not a valid node name.";
  if ("pool" in a && !POOL_RE.test(a.pool)) return "That is not a valid node pool name.";
  switch (a.action) {
    case "set-runner":
      return NAME_RE.test(a.namespace) && NAME_RE.test(a.set) ? null : "That is not a valid name.";
    case "scale-pool":
      return inRange(a.count, 0, MAX_NODES) ? null : `Use a whole number from 0 to ${MAX_NODES}.`;
    case "configure-pool":
      if (!SURGE_RE.test(a.maxSurge)) return "Extra nodes must be a number such as 1, or a share such as 33%.";
      if (!inRange(a.drainMinutes, 5, 1440)) return "The wait must be from 5 to 1440 minutes.";
      return labelsError(a.labels, a.taints);
    case "add-pool":
      if (!POOL_RE.test(a.name)) return "Use up to 12 lowercase letters and numbers for the name, starting with a letter.";
      if (!VM_SIZE_RE.test(a.size)) return "Size must be an Azure size such as Standard_D4ads_v7.";
      if (a.mode !== "User" && a.mode !== "System") return "Choose what the pool is for.";
      if (a.os !== "AzureLinux" && a.os !== "Ubuntu") return "Choose a system from the list.";
      if (a.mode === "System" && a.spot) return "Spot nodes can disappear at any time, so they cannot run the cluster's own services.";
      if (a.diskGb !== null && !inRange(a.diskGb, 30, 2048)) return "The disk must be from 30 to 2048 GB.";
      if (a.autoscale) return autoscaleError(a.mode, a.autoscale.min, a.autoscale.max) ?? labelsError(a.labels, a.taints);
      return inRange(a.count, a.mode === "System" ? 1 : 0, MAX_NODES) ? labelsError(a.labels, a.taints) : `Use a whole number of nodes up to ${MAX_NODES}.`;
    case "upgrade":
      return VERSION_RE.test(a.version) ? null : "That is not a Kubernetes version.";
    case "set-updates":
      if (!UPGRADE_CHANNELS.includes(a.upgradeChannel) || !NODE_OS_CHANNELS.includes(a.nodeOsChannel)) return "Choose an option from the list.";
      return a.upgradeChannel === "node-image" && a.nodeOsChannel !== "NodeImage" ? `With “${CHANNEL_TEXT["node-image"]}”, Azure needs the node system on “${NODE_OS_TEXT.NodeImage}”.` : null;
    case "set-tier":
      return TIERS.includes(a.tier) ? null : "Choose a tier from the list.";
    case "set-autoscaler":
      if (!inRange(a.unneededMinutes, 1, 1440) || !inRange(a.afterAddMinutes, 1, 1440)) return "Use whole minutes from 1 to 1440.";
      return a.threshold >= 0.1 && a.threshold <= 0.9 ? null : "Use a share from 10 to 90%.";
    case "set-window":
      if (!DAYS.includes(a.day) || !TIME_RE.test(a.start) || !OFFSET_RE.test(a.utcOffset)) return "Choose a day and a start time.";
      return inRange(a.hours, 4, 24) ? null : "The window must be from 4 to 24 hours long.";
    default:
      return null;
  }
}

const lives = (r: ArcRunner) => r.state !== "failed" && r.state !== "finishing";
const names = (sets: ArcRunnerSet[]) => sets.map((s) => s.name).join(", ");

/** Azure is still carrying out an earlier change, and refuses new ones until it is done. */
export function azureWorking(cluster: AksCluster): string | null {
  if (!SETTLED.includes(cluster.provisioning)) return cluster.provisioning;
  return cluster.pools.find((p) => !SETTLED.includes(p.provisioning))?.provisioning ?? null;
}

/** No runner can have a job, or get one, anywhere in the cluster. */
function clusterQuietError(s: ArcSnapshot): string | null {
  const open = s.sets.filter((x) => !x.paused);
  if (open.length) return `Pause ${names(open)} first, so this cannot stop a running job.`;
  const active = s.runners.filter(lives).length;
  return active ? `Wait for ${plural(active, "runner")} to finish first.` : null;
}

/** The same, for these nodes only: they are paused and empty, or the whole cluster is quiet. */
function nodesQuietError(s: ArcSnapshot, nodes: ArcNode[]): string | null {
  if (!nodes.length || !clusterQuietError(s)) return null;
  const open = nodes.filter((n) => !n.paused);
  if (open.length) return nodes.length === 1 ? "Pause this node first, so this cannot stop a running job." : "Pause every node in this pool first, or pause the runner sets, so this cannot stop a running job.";
  const here = new Set(nodes.map((n) => n.name));
  const active = s.runners.filter((r) => lives(r) && r.node !== null && here.has(r.node)).length;
  return active ? `Wait for ${plural(active, "runner")} here to finish first.` : null;
}

/** Sets with nowhere else to run if `pool` stopped taking runners. */
const stranded = (s: ArcSnapshot, pool: AksPool): ArcRunnerSet[] => {
  const elsewhere = s.cluster.pools.some((p) => p.name !== pool.name && !p.taints.some((t) => t.endsWith(":NoSchedule")));
  return s.sets.filter((x) => x.settings.pool === pool.name || (x.settings.pool === null && !elsewhere));
};

const canUse = (set: ArcRunnerSet, pool: string) => set.settings.pool === null || set.settings.pool === pool;

function poolBlocked(s: ArcSnapshot, a: Extract<ManageAction, { pool: string }>): string | null {
  const pool = s.cluster.pools.find((p) => p.name === a.pool);
  if (!pool) return `There is no node pool named ${a.pool}.`;
  const nodes = s.nodes.filter((n) => n.pool === pool.name);
  const system = pool.mode === "System";
  switch (a.action) {
    case "scale-pool":
      if (pool.autoscale) return "Turn off autoscaling for this pool first.";
      if (a.count === 0 && system) return "This pool runs the cluster's own services, so it needs at least one node.";
      if (a.count >= pool.count) return null;
      // Azure picks which nodes go, so all of them must be free.
      return nodesQuietError(s, nodes) && "Azure chooses which nodes go, so a job could be stopped. Remove a specific node instead, or pause the runner sets first.";
    case "autoscale-pool": {
      const error = autoscaleError(pool.mode, a.min, a.max);
      if (error) return error;
      const loose = s.sets.filter((x) => canUse(x, pool.name) && !x.settings.keepNode);
      return loose.length ? `Turn on “Keep its node” in the runner settings of ${names(loose)} first. Without it, autoscaling can remove a node while a job runs on it.` : null;
    }
    case "configure-pool": {
      const added = a.taints.filter((t) => t.endsWith(":NoSchedule") && !pool.taints.includes(t));
      const stuck = added.length ? stranded(s, pool) : [];
      return stuck.length ? `${names(stuck)} can only run on this pool, and this taint would keep new runners off it. Add another pool first.` : null;
    }
    case "update-image":
      return nodesQuietError(s, nodes);
    case "delete-pool": {
      if (system && s.cluster.pools.filter((p) => p.mode === "System").length === 1) return "This is the only pool for the cluster's own services, so it has to stay.";
      const stuck = stranded(s, pool);
      return stuck.length ? `${names(stuck)} would have nowhere to run. Change its node pool, or add another pool, first.` : nodesQuietError(s, nodes);
    }
    default:
      return null;
  }
}

function nodeBlocked(s: ArcSnapshot, a: Extract<ManageAction, { node: string }>): string | null {
  // A node that is gone can still have a limit to clear.
  if (a.action === "clear-limit") return null;
  const node = s.nodes.find((n) => n.name === a.node);
  if (!node) return `There is no node named ${a.node}.`;
  if (a.action === "set-limit") return limitError(a.max, node.total);
  if (a.action === "restart-node") return nodesQuietError(s, [node]);
  if (a.action !== "remove-node") return null;
  const pool = s.cluster.pools.find((p) => p.name === node.pool);
  if (pool?.mode === "System" && pool.count <= 1) return "This is the last node for the cluster's own services, so it has to stay.";
  if (pool?.autoscale && pool.count <= pool.autoscale.min) return `Autoscaling keeps at least ${plural(pool.autoscale.min, "node")} here. Lower that first.`;
  return nodesQuietError(s, [node]);
}

/** Azure rebuilds every node at once when their updates move to or from the system's own updater. */
export const rebuildsNodes = (cluster: AksCluster, a: Extract<ManageAction, { action: "set-updates" }>) =>
  (cluster.nodeOsChannel === "Unmanaged") !== (a.nodeOsChannel === "Unmanaged");

const IN_CLUSTER = new Set<ManageAction["action"]>(["set-runner", "pause-node", "resume-node", "set-limit", "clear-limit"]);

/** Why this change has to wait or cannot be made now, or null. */
export function blockedReason(s: ArcSnapshot, a: ManageAction): string | null {
  const working = azureWorking(s.cluster);
  if (working && !IN_CLUSTER.has(a.action)) return `Azure is still working on the last change (${working.toLowerCase()}).`;
  if (a.action === "start") return s.cluster.running ? "The cluster is already running." : null;
  if (!s.cluster.running) return "Start the cluster first.";
  if ("node" in a) return nodeBlocked(s, a);
  if ("pool" in a) return poolBlocked(s, a);
  if (a.action === "stop" || a.action === "upgrade" || (a.action === "set-updates" && rebuildsNodes(s.cluster, a))) return clusterQuietError(s);
  if (a.action === "add-pool") return s.cluster.pools.some((p) => p.name === a.name) ? `There is already a pool named ${a.name}.` : null;
  if (a.action !== "set-runner") return null;
  if (!s.sets.some((x) => x.namespace === a.namespace && x.name === a.set)) return `There is no runner set named ${a.set}.`;
  const autoscaled = s.cluster.pools.find((p) => p.autoscale && (a.settings.pool === null || a.settings.pool === p.name));
  if (autoscaled && !a.settings.keepNode) return `Leave “Keep its node” on while ${autoscaled.name} scales by itself, or a running job could lose its node.`;
  return settingsError(a.settings, s.nodes, s.cluster.pools);
}

/** The `az` arguments for a change made in Azure, or null for one made inside the cluster. Never waits for it to finish. */
export function azArgs(cluster: AksCluster, a: ManageAction): string[] | null {
  const whole = (verb: string, ...rest: string[]) => ["aks", verb, "-g", cluster.resourceGroup, "-n", cluster.cluster, ...rest, "--no-wait"];
  const pool = (verb: string, name: string, ...rest: string[]) => ["aks", "nodepool", verb, "-g", cluster.resourceGroup, "--cluster-name", cluster.cluster, "--name", name, ...rest, "--no-wait"];
  const current = "pool" in a ? cluster.pools.find((p) => p.name === a.pool) : undefined;
  switch (a.action) {
    case "stop":
    case "start":
      return whole(a.action);
    case "upgrade":
      return whole("upgrade", "--kubernetes-version", a.version, "--yes");
    case "set-updates":
      return whole("update", "--auto-upgrade-channel", a.upgradeChannel, "--node-os-upgrade-channel", a.nodeOsChannel);
    case "set-tier":
      return whole("update", "--tier", a.tier.toLowerCase());
    case "set-autoscaler":
      return whole(
        "update", "--cluster-autoscaler-profile",
        `scale-down-unneeded-time=${a.unneededMinutes}m`, `scale-down-delay-after-add=${a.afterAddMinutes}m`, `scale-down-utilization-threshold=${a.threshold}`,
      );
    case "scale-pool":
      return pool("scale", a.pool, "--node-count", String(a.count));
    case "autoscale-pool":
      return pool("update", a.pool, current?.autoscale ? "--update-cluster-autoscaler" : "--enable-cluster-autoscaler", "--min-count", String(a.min), "--max-count", String(a.max));
    case "autoscale-off":
      return pool("update", a.pool, "--disable-cluster-autoscaler");
    case "configure-pool": {
      // Both lists are replaced whole, so Azure's own entries go back in.
      const labels = Object.entries({ ...Object.fromEntries(Object.entries(current?.labels ?? {}).filter(([k]) => isAzureOwned(k))), ...a.labels });
      const taints = [...(current?.taints ?? []).filter(isAzureOwned), ...a.taints];
      return pool(
        "update", a.pool, "--labels", ...(labels.length ? labels.map(([k, v]) => `${k}=${v}`) : [""]),
        "--node-taints", taints.join(","), "--max-surge", a.maxSurge, "--drain-timeout", String(a.drainMinutes),
      );
    }
    case "update-image":
      return pool("upgrade", a.pool, "--node-image-only", "--yes");
    case "delete-pool":
      return pool("delete", a.pool);
    case "remove-node":
      return null;
    case "add-pool": {
      const labels = Object.entries(a.labels).map(([k, v]) => `${k}=${v}`);
      return pool(
        "add", a.name, "--node-vm-size", a.size, "--mode", a.mode, "--os-sku", a.os,
        ...(a.autoscale
          ? ["--enable-cluster-autoscaler", "--min-count", String(a.autoscale.min), "--max-count", String(a.autoscale.max), "--node-count", String(a.autoscale.min)]
          : ["--node-count", String(a.count)]),
        ...(a.spot ? ["--priority", "Spot", "--eviction-policy", "Delete"] : []),
        ...(a.diskGb === null ? [] : ["--node-osdisk-size", String(a.diskGb)]),
        ...(labels.length ? ["--labels", ...labels] : []),
        ...(a.taints.length ? ["--node-taints", a.taints.join(",")] : []),
      );
    }
    default:
      return null;
  }
}

export const removeNodeArgs = (cluster: AksCluster, pool: string, node: string) => [
  "aks", "nodepool", "delete-machines", "-g", cluster.resourceGroup, "--cluster-name", cluster.cluster, "--name", pool, "--machine-names", node, "--no-wait",
];

/** A node's Azure address → the command that restarts just that machine; null when it is not in a scale set. */
export function restartArgs(providerId: string | undefined): string[] | null {
  const m = /^azure:\/\/\/subscriptions\/[\w-]+\/resourceGroups\/([\w(][\w.()-]*)\/providers\/Microsoft\.Compute\/virtualMachineScaleSets\/(\w[\w-]*)\/virtualMachines\/(\d+)$/i.exec(providerId ?? "");
  return m && ["vmss", "restart", "-g", m[1], "-n", m[2], "--instance-ids", m[3], "--no-wait"];
}

export const windowArgs = (cluster: AksCluster, verb: "add" | "update" | "delete", name: string, w?: MaintenanceWindow) => [
  "aks", "maintenanceconfiguration", verb, "-g", cluster.resourceGroup, "--cluster-name", cluster.cluster, "--name", name,
  ...(w ? ["--schedule-type", "Weekly", "--interval-weeks", "1", "--day-of-week", w.day, "--start-time", w.start, "--duration", String(w.hours), `--utc-offset=${w.utcOffset}`] : []),
];
