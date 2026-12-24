/**
 * Server-only: changes nodes, node pools, the cluster and what each runner gets. Every change is checked against a fresh
 * read first, because the page may be a few seconds old and some changes would stop running jobs.
 */
import { invalidateMemo, memoize } from "@/lib/github/client";
import { SNAPSHOT_KEY, getArcSnapshot, objectPath } from "./control";
import { helmValues } from "./helm-values";
import { azJson, azText, forgetCluster, kube, kubeOrNull } from "./kube";
import { WINDOW_NAMES, azArgs, blockedReason, inputError, removeNodeArgs, restartArgs, windowArgs } from "./manage-plan";
import { limitObjects, limitPath } from "./node-limit";
import type { KubeNode, KubeRunnerSet } from "./parse";
import { settingsPatch } from "./runner-settings";
import type { AksDetails, AksTarget, ArcSnapshot, MaintenanceWindow, ManageAction } from "./types";

const DETAILS_KEY = "arc-details";
const DETAILS_TTL_MS = 5 * 60_000;
const MANAGER = "fieldManager=flightdeck";

function forgetAll(): void {
  invalidateMemo(SNAPSHOT_KEY);
  invalidateMemo(DETAILS_KEY);
  forgetCluster();
}

const nodePath = (node: string) => `/api/v1/nodes/${node}`;

async function applyLimit(t: AksTarget, s: ArcSnapshot, name: string, max: number): Promise<void> {
  const node = s.nodes.find((n) => n.name === name);
  if (!node || !s.slot) throw new Error("There is no runner size to count with yet. Create a runner set first.");
  const live = await kube<KubeNode>(t, nodePath(name));
  for (const o of limitObjects({ name, taints: live.spec?.taints ?? [] }, s.slot.request, max, node.total)) {
    await kube(t, `${o.path}?${MANAGER}&force=true`, { method: "APPLY", body: o.body });
  }
}

/** A new runner size changes how many fit, so the space held back by each limit is worked out again. */
async function refreshLimits(t: AksTarget): Promise<void> {
  invalidateMemo(SNAPSHOT_KEY);
  const s = await getArcSnapshot(t);
  for (const node of s.nodes) if (node.limit?.stale) await applyLimit(t, s, node.name, node.limit.max);
}

const clearLimit = (t: AksTarget, node: string) => kubeOrNull(t, limitPath(node), { method: "DELETE" });

async function setNodePaused(t: AksTarget, s: ArcSnapshot, node: string, paused: boolean): Promise<void> {
  await kube(t, `${nodePath(node)}?${MANAGER}`, { method: "PATCH", body: { spec: { unschedulable: paused || null } } });
  if (!paused) return;
  // An idle runner here could still get a job. ARC asks GitHub first and keeps the runner if one has just arrived.
  const idle = s.runners.filter((r) => r.node === node && r.state === "idle");
  await Promise.all(idle.map((r) => kubeOrNull(t, objectPath("ephemeralrunners", r.namespace, r.name), { method: "DELETE" })));
}

interface AzWindow {
  name: string;
  maintenanceWindow?: { durationHours: number; startTime: string; utcOffset?: string | null; schedule: { weekly?: { dayOfWeek: string } | null } } | null;
}

const listWindows = (t: AksTarget) => azJson<AzWindow[]>(["aks", "maintenanceconfiguration", "list", "-g", t.resourceGroup, "--cluster-name", t.cluster]);

async function setWindow(t: AksTarget, s: ArcSnapshot, window: MaintenanceWindow | null): Promise<void> {
  const existing = new Set((await listWindows(t)).map((w) => w.name));
  // One at a time: Azure refuses two changes to the same cluster at once.
  for (const name of WINDOW_NAMES) {
    if (window) await azText(windowArgs(s.cluster, existing.has(name) ? "update" : "add", name, window));
    else if (existing.has(name)) await azText(windowArgs(s.cluster, "delete", name));
  }
}

async function apply(t: AksTarget, s: ArcSnapshot, a: ManageAction): Promise<void> {
  switch (a.action) {
    case "set-runner": {
      const path = objectPath("autoscalingrunnersets", a.namespace, a.set);
      const set = await kube<KubeRunnerSet>(t, path);
      await kube(t, `${path}?${MANAGER}`, { method: "PATCH", body: settingsPatch(set, a.settings, s.cluster.pools) });
      return refreshLimits(t);
    }
    case "pause-node":
      return setNodePaused(t, s, a.node, true);
    case "resume-node":
      return setNodePaused(t, s, a.node, false);
    case "set-limit":
      return applyLimit(t, s, a.node, a.max);
    case "clear-limit":
      return void (await clearLimit(t, a.node));
    case "restart-node": {
      const args = restartArgs((await kube<KubeNode>(t, nodePath(a.node))).spec?.providerID);
      if (!args) throw new Error("Flightdeck cannot restart this kind of node. Remove it instead, and Azure adds a new one when you scale the pool.");
      return void (await azText(args));
    }
    case "remove-node": {
      const pool = s.nodes.find((n) => n.name === a.node)?.pool;
      if (!pool) throw new Error("This node is not in a node pool, so Azure cannot remove it.");
      await azText(removeNodeArgs(s.cluster, pool, a.node));
      return void (await clearLimit(t, a.node));
    }
    case "set-window":
      return setWindow(t, s, { day: a.day, start: a.start, hours: a.hours, utcOffset: a.utcOffset });
    case "clear-window":
      return setWindow(t, s, null);
    default: {
      const args = azArgs(s.cluster, a);
      if (!args) throw new Error("Flightdeck does not know how to do that.");
      await azText(args);
    }
  }
}

export async function runManageAction(t: AksTarget, a: ManageAction): Promise<void> {
  const invalid = inputError(a);
  if (invalid) throw new Error(invalid);
  forgetAll();
  const snapshot = await getArcSnapshot(t);
  const blocked = blockedReason(snapshot, a);
  if (blocked) throw new Error(blocked);
  try {
    await apply(t, snapshot, a);
  } finally {
    forgetAll();
  }
}

export function getAksDetails(t: AksTarget): Promise<AksDetails> {
  return memoize(`${DETAILS_KEY}:${t.resourceGroup}/${t.cluster}`, DETAILS_TTL_MS, async () => {
    const [upgrades, windows] = await Promise.all([
      azJson<string[] | null>([
        "aks", "get-upgrades", "-g", t.resourceGroup, "-n", t.cluster, "--query", "controlPlaneProfile.upgrades[?!isPreview].kubernetesVersion",
      ]),
      listWindows(t),
    ]);
    const saved = windows.find((w) => WINDOW_NAMES.includes(w.name))?.maintenanceWindow;
    return {
      upgrades: (upgrades ?? []).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })),
      window: saved?.schedule.weekly
        ? { day: saved.schedule.weekly.dayOfWeek, start: saved.startTime, hours: saved.durationHours, utcOffset: saved.utcOffset || "+00:00" }
        : null,
    };
  });
}

/** The Helm values that match a live runner set. Holds the name of its token secret, never the token. */
export async function getHelmValues(t: AksTarget, namespace: string, set: string): Promise<string> {
  return helmValues(await kube<KubeRunnerSet>(t, objectPath("autoscalingrunnersets", namespace, set)));
}
