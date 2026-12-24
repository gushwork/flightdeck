/** Pure: what a change interrupts, worked out for this cluster and these exact values. Shown next to the button that makes it. */
import { rebuildsNodes } from "./manage-plan";
import type { ArcNode, ArcSnapshot, ManageAction, RunnerSettings } from "./types";

export type DowntimeKind = "stops" | "down" | "risk" | "wait";
export interface Downtime {
  kind: DowntimeKind;
  text: string;
}

export const DOWNTIME_TITLE: Record<DowntimeKind, string> = {
  stops: "Can stop running jobs",
  down: "Causes downtime",
  risk: "Can cause downtime",
  wait: "New jobs may wait",
};

const AFTER = "No job runs on this cluster until it is done and you resume the runner sets.";
const runnerCount = (n: number) => `${n} runner${n === 1 ? "" : "s"}`;

/** What is left for new runners once the nodes in `closed` hold only `keep` each. Null when it is still enough for every set. */
function lessSpace(s: ArcSnapshot, closed: (n: ArcNode) => boolean, keep = 0): Downtime | null {
  const left = s.nodes.reduce((sum, n) => sum + (n.ready && !n.paused && !closed(n) ? (n.limit?.max ?? n.total) : closed(n) ? keep : 0), 0);
  if (left === 0) return { kind: "down", text: "No other node takes runners, so every new job waits until one does. GitHub cancels a job that has waited 24 hours." };
  const wanted = s.sets.filter((x) => !x.paused).reduce((sum, x) => sum + (x.max ?? Infinity), 0);
  if (wanted <= left) return null;
  return { kind: "wait", text: `This leaves space for ${runnerCount(left)} at once, and your runner sets may start ${wanted === Infinity ? "any number" : `up to ${wanted}`}. The rest wait for a free space.` };
}

const controllerAway = (then: string): Downtime => ({ kind: "down", text: `The runner controller is on this node, so no new job starts anywhere on the cluster until ${then}. Allow a few minutes.` });

function settingsDowntime(now: RunnerSettings, next: RunnerSettings, paused: boolean): (Downtime | null)[] {
  const lower = next.memoryLimit !== null && next.memoryLimit < (now.memoryLimit ?? Infinity);
  return [
    next.image !== now.image ? { kind: "risk", text: "If the new image is wrong or cannot be downloaded, no new job starts until you change it back." } : null,
    lower ? { kind: "stops", text: `From now on, a job that needs more than ${Number(((next.memoryLimit ?? 0) / 1024).toFixed(2))} GB of memory is stopped.` } : null,
    paused ? null : { kind: "wait", text: "Runners waiting for a job are replaced, so a job that starts now can wait a little longer." },
  ];
}

function each(s: ArcSnapshot, a: ManageAction): (Downtime | null)[] {
  const node = "node" in a ? s.nodes.find((n) => n.name === a.node) : undefined;
  const pool = "pool" in a ? s.cluster.pools.find((p) => p.name === a.pool) : undefined;
  const here = (n: ArcNode) => n.name === node?.name;
  const inPool = (n: ArcNode) => n.pool === pool?.name;
  switch (a.action) {
    case "set-runner": {
      const set = s.sets.find((x) => x.namespace === a.namespace && x.name === a.set);
      return set ? settingsDowntime(set.settings, a.settings, set.paused) : [];
    }
    case "pause-node":
      return [lessSpace(s, here)];
    case "set-limit":
      return [lessSpace(s, here, node?.paused ? 0 : a.max)];
    case "restart-node":
      return [node?.runsArc ? controllerAway("the node is back") : null, lessSpace(s, here)];
    case "remove-node":
      return [node?.runsArc ? controllerAway("it has moved to another node") : null, lessSpace(s, here)];
    case "scale-pool":
      if (!pool || a.count >= pool.count) return [];
      return [a.count === 0 ? lessSpace(s, inPool) : { kind: "wait", text: "Fewer runners fit at once, so more jobs wait when it is busy. If the runner controller has to move, new jobs also wait a few minutes." }];
    case "autoscale-pool":
      return [a.min < a.max ? { kind: "wait", text: "When the nodes are full, a job waits a few minutes for a new node to start." } : null];
    case "configure-pool": {
      const added = a.taints.some((t) => t.endsWith(":NoSchedule") && !pool?.taints.includes(t));
      const loose = s.sets.filter((x) => x.settings.pool === null).map((x) => x.name);
      return [added && loose.length ? { kind: "wait", text: `New runners of ${loose.join(", ")} no longer start on this pool, because it is not chosen in their settings. Runners already here keep running.` } : null];
    }
    case "update-image":
      return [{ kind: "down", text: "No job runs on these nodes until Azure has replaced them all and you resume. Plan for up to an hour." }];
    case "delete-pool":
      return [lessSpace(s, inPool)];
    case "add-pool":
      return [a.spot ? { kind: "stops", text: "Azure can take a Spot node back at any moment, and the jobs on it stop." } : null];
    case "stop":
      return [
        { kind: "down", text: "No job runs on this cluster until you start it again. GitHub cancels a job that has waited 24 hours." },
        { kind: "risk", text: "Azure gives your machines to others while the cluster is stopped. If this region is short of them, the cluster may not start when you need it." },
      ];
    case "upgrade":
      return [{ kind: "down", text: `${AFTER} Plan for up to an hour.` }];
    case "set-updates": {
      const replaces = a.upgradeChannel !== "none" || a.nodeOsChannel === "NodeImage" || a.nodeOsChannel === "SecurityPatch";
      return [
        rebuildsNodes(s.cluster, a) ? { kind: "down", text: `This choice makes Azure rebuild every node as soon as you save. ${AFTER}` } : null,
        replaces ? { kind: "stops", text: "Azure replaces nodes by itself and does not wait for jobs on them. Set an update window at a quiet time." } : null,
      ];
    }
    case "clear-window":
      return [{ kind: "stops", text: "Without a window, Azure can replace a node at any time and stop the jobs on it." }];
    case "resume-node":
    case "clear-limit":
    case "autoscale-off":
    case "start":
    case "set-tier":
    case "set-autoscaler":
    case "set-window":
      return [];
  }
}

/** Everything this change can interrupt, most certain first. Empty = nothing. */
export const downtimeOf = (s: ArcSnapshot, a: ManageAction): Downtime[] => each(s, a).filter((d) => d !== null);
