/**
 * Server-only: reads and controls GitHub runners on AKS. It only ever calls the AKS cluster (plus one read of
 * GitHub's runner list), so nothing here can change the runner VMs or their registrations.
 */
import { githubFetch, invalidateMemo, memoize } from "@/lib/github/client";
import { scopeFromRunnerUrl } from "@/lib/runner/fleet-plan";
import { KubeError, describeCluster, kube, kubeOrNull } from "./kube";
import { LIMIT_NAMESPACE, type LimitDeployment } from "./node-limit";
import {
  PAUSED_ANNOTATION,
  RELABEL_LABEL,
  buildSnapshot,
  isRegistered,
  limitsError,
  limitsPatch,
  pausePatch,
  relabelError,
  relabelledSet,
  resumePatch,
  runnerState,
  type KubeDeployment,
  type KubeListener,
  type KubeMetric,
  type KubeNode,
  type KubePod,
  type KubeRunner,
  type KubeRunnerSet,
  type RawCluster,
} from "./parse";
import type { AksTarget, ArcAction, ArcSnapshot } from "./types";

const SNAPSHOT_TTL_MS = 3_000;
const GITHUB_TTL_MS = 60_000;
/** ARC first takes the set off GitHub, which normally needs a few seconds. */
const RELABEL_WAIT_MS = 60_000;
const RELABEL_POLL_MS = 2_000;
export const SNAPSHOT_KEY = "arc-snapshot";
const ARC_API = "/apis/actions.github.com/v1alpha1";
const NAME_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

type List<T> = { items: T[] };

function githubRunners(scope: string): Promise<{ name: string; labels: string[] }[]> {
  return memoize(`arc-github:${scope}`, GITHUB_TTL_MS, async () => {
    const all: { name: string; labels: string[] }[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await githubFetch<{ total_count: number; runners: { name: string; labels: { name: string }[] }[] }>(
        `/${scope}/actions/runners?per_page=100&page=${page}`,
      );
      all.push(...res.runners.map((r) => ({ name: r.name, labels: r.labels.map((l) => l.name) })));
      if (res.runners.length < 100 || all.length >= res.total_count) break;
    }
    return all;
  });
}

async function readGithub(sets: KubeRunnerSet[]): Promise<RawCluster["github"]> {
  const scopes = [...new Set(sets.map((s) => scopeFromRunnerUrl(s.spec.githubConfigUrl)).filter((s) => s !== null))];
  try {
    return (await Promise.all(scopes.map(githubRunners))).flat();
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function tokenSecrets(t: AksTarget, sets: KubeRunnerSet[]): Promise<string[]> {
  const wanted = [...new Set(sets.filter((s) => s.spec.githubConfigSecret).map((s) => `${s.metadata.namespace}/${s.spec.githubConfigSecret}`))];
  const found = await Promise.all(
    wanted.map(async (ref) => {
      const [namespace, name] = ref.split("/");
      return (await kubeOrNull(t, `/api/v1/namespaces/${namespace}/secrets/${name}`, { metadataOnly: true })) ? ref : null;
    }),
  );
  return found.filter((ref) => ref !== null);
}

async function readCluster(t: AksTarget): Promise<RawCluster> {
  const [nodes, pods, metrics, controllers, relabels, limits, sets, runners, listeners] = await Promise.all([
    kube<List<KubeNode>>(t, "/api/v1/nodes"),
    kube<List<KubePod>>(t, "/api/v1/pods"),
    // Metrics lag behind on a new cluster; the page works without them.
    kube<List<KubeMetric>>(t, "/apis/metrics.k8s.io/v1beta1/nodes").catch(() => null),
    kube<List<KubeDeployment>>(t, "/apis/apps/v1/deployments?labelSelector=app.kubernetes.io%2Fpart-of%3Dgha-rs-controller"),
    kube<List<RawCluster["relabels"][number]>>(t, `/api/v1/configmaps?labelSelector=${encodeURIComponent(RELABEL_LABEL)}`),
    kube<List<LimitDeployment>>(t, `/apis/apps/v1/namespaces/${LIMIT_NAMESPACE}/deployments`),
    kubeOrNull<List<KubeRunnerSet>>(t, `${ARC_API}/autoscalingrunnersets`),
    kubeOrNull<List<KubeRunner>>(t, `${ARC_API}/ephemeralrunners`),
    kubeOrNull<List<KubeListener>>(t, `${ARC_API}/autoscalinglisteners`),
  ]);
  const [secrets, github] = await Promise.all([tokenSecrets(t, sets?.items ?? []), readGithub(sets?.items ?? [])]);
  return {
    nodes: nodes.items,
    pods: pods.items,
    metrics: metrics?.items ?? [],
    controllers: controllers.items,
    arc: sets && runners && listeners ? { sets: sets.items, runners: runners.items, listeners: listeners.items } : null,
    secrets,
    relabels: relabels.items,
    limits: limits.items,
    github,
  };
}

export function getArcSnapshot(t: AksTarget): Promise<ArcSnapshot> {
  return memoize(`${SNAPSHOT_KEY}:${t.resourceGroup}/${t.cluster}`, SNAPSHOT_TTL_MS, async () => {
    const cluster = await describeCluster(t);
    return buildSnapshot(cluster, cluster.running ? await readCluster(t) : null, new Date().toISOString());
  });
}

export function objectPath(kind: "autoscalingrunnersets" | "ephemeralrunners", namespace: string, name: string): string {
  if (!NAME_RE.test(namespace) || !NAME_RE.test(name)) throw new Error("That is not a valid name.");
  return `${ARC_API}/namespaces/${namespace}/${kind}/${name}`;
}

const copyPath = (namespace: string, set: string) => `/api/v1/namespaces/${namespace}/configmaps/flightdeck-relabel-${set}`;

/** Second half of a label change: wait until the old set is gone, then create it again from the saved copy. Safe to repeat. */
async function finishRelabel(t: AksTarget, namespace: string, name: string): Promise<void> {
  const path = objectPath("autoscalingrunnersets", namespace, name);
  const copy = await kubeOrNull<{ data: { set: string } }>(t, copyPath(namespace, name));
  if (!copy) return;
  const deadline = Date.now() + RELABEL_WAIT_MS;
  let live = await kubeOrNull<KubeRunnerSet>(t, path);
  while (live?.metadata.deletionTimestamp) {
    if (Date.now() > deadline) {
      throw new Error(`${name} is still being taken off GitHub. Its new labels are saved in the cluster; choose Finish in a minute.`);
    }
    await new Promise((resolve) => setTimeout(resolve, RELABEL_POLL_MS));
    live = await kubeOrNull<KubeRunnerSet>(t, path);
  }
  if (!live) {
    const set = JSON.parse(copy.data.set) as KubeRunnerSet;
    // Created in Helm's name, or its next upgrade would be refused because someone else owns these settings.
    const owner = set.metadata.labels?.["app.kubernetes.io/managed-by"] === "Helm" ? "helm" : "flightdeck";
    await kube(t, `${path}?fieldManager=${owner}`, { method: "APPLY", body: set });
  }
  await kube(t, copyPath(namespace, name), { method: "DELETE" });
}

async function relabel(t: AksTarget, namespace: string, name: string, labels: string[]): Promise<void> {
  const path = objectPath("autoscalingrunnersets", namespace, name);
  await finishRelabel(t, namespace, name);
  const [set, runners] = await Promise.all([
    kube<KubeRunnerSet>(t, path),
    kube<List<KubeRunner>>(t, `${ARC_API}/namespaces/${namespace}/ephemeralrunners?labelSelector=${encodeURIComponent(`actions.github.com/scale-set-name=${name}`)}`),
  ]);
  const paused = set.metadata.annotations?.[PAUSED_ANNOTATION] !== undefined;
  const error = relabelError({ registered: isRegistered(set), paused }, runners.items.map(runnerState), labels);
  if (error) throw new Error(error);
  // Saved in the cluster first, so the set can be put back even if Flightdeck stops halfway.
  await kube(t, copyPath(namespace, name).replace(/\/[^/]+$/, ""), {
    method: "POST",
    body: {
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: `flightdeck-relabel-${name}`, labels: { [RELABEL_LABEL]: name } },
      data: { set: JSON.stringify(relabelledSet(set, labels)) },
    },
  });
  try {
    // Refused when anything changed since the checks above, for example a resume in another tab.
    await kube(t, path, { method: "DELETE", body: { apiVersion: "v1", kind: "DeleteOptions", preconditions: { resourceVersion: set.metadata.resourceVersion } } });
  } catch (err) {
    // Only a refusal proves the set is still there. After a lost connection it may be gone, so the copy stays.
    if (!(err instanceof KubeError)) throw err;
    await kube(t, copyPath(namespace, name), { method: "DELETE" });
    throw err.status === 409 ? new Error(`${name} changed a moment ago, so its labels were left alone. Try again.`) : err;
  }
  await finishRelabel(t, namespace, name);
}

async function applyAction(t: AksTarget, a: ArcAction): Promise<void> {
  if (a.action === "remove-failed") {
    const path = objectPath("ephemeralrunners", a.namespace, a.runner);
    // Checked again here: the page may be a few seconds old, and a working runner must never be deleted.
    if (runnerState(await kube<KubeRunner>(t, path)) !== "failed") throw new Error("That runner has not failed, so it was left alone.");
    await kube(t, path, { method: "DELETE" });
    return;
  }
  if (a.action === "set-labels") return relabel(t, a.namespace, a.set, a.labels);
  if (a.action === "finish-labels") return finishRelabel(t, a.namespace, a.set);
  const path = objectPath("autoscalingrunnersets", a.namespace, a.set);
  if (a.action === "set-limits") {
    const error = limitsError(a.min, a.max);
    if (error) throw new Error(error);
    await kube(t, path, { method: "PATCH", body: limitsPatch(a.min, a.max) });
    return;
  }
  const set = await kube<KubeRunnerSet>(t, path);
  const saved = set.metadata.annotations?.[PAUSED_ANNOTATION];
  if (a.action === "pause") {
    // Pausing twice would save 0,0 as the limits to go back to.
    if (saved !== undefined) return;
    await kube(t, path, { method: "PATCH", body: pausePatch({ min: set.spec.minRunners ?? 0, max: set.spec.maxRunners ?? null }) });
    return;
  }
  const patch = resumePatch(saved);
  if (!patch) throw new Error("The limits from before the pause are missing. Set new limits instead.");
  await kube(t, path, { method: "PATCH", body: patch });
}

export async function runArcAction(t: AksTarget, action: ArcAction): Promise<void> {
  try {
    await applyAction(t, action);
  } finally {
    invalidateMemo(SNAPSHOT_KEY);
  }
}
