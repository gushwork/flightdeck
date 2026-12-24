/**
 * Server-only: jobs that ran on AKS. A runner is deleted after its job, so the list comes from the ARC listener's log.
 * That log is lost when the listener restarts (every limit change does that), so jobs are also kept in `~/.flightdeck`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import path from "path";
import { getGithubToken, githubFetch, memoize } from "@/lib/github/client";
import { dataFile } from "./config";
import { mergeJobs, parseListenerLog, readableLog, withResult, type GithubJob } from "./job-log";
import { kubeOrNull, kubeText } from "./kube";
import type { KubeListener } from "./parse";
import type { AksTarget, ArcJobsView, ArcLoggedJob } from "./types";

const JOBS_TTL_MS = 5_000;
const GITHUB_TIMEOUT_MS = 15_000;
const LOOKUPS_AT_ONCE = 20;
/** About a thousand jobs. Later reads only ask for what is new. */
const FIRST_READ_LINES = 20_000;
const OVERLAP_MS = 60_000;

type Saved = Record<string, ArcLoggedJob[]>;

const storeFile = () => dataFile("runner-aks-jobs.json");
const clusterKey = (t: AksTarget) => `${t.resourceGroup}/${t.cluster}`;
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function readSaved(): Saved {
  try {
    return JSON.parse(readFileSync(storeFile(), "utf8")) as Saved;
  } catch {
    return {};
  }
}

function save(t: AksTarget, jobs: ArcLoggedJob[]): void {
  const file = storeFile();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Written next to it and then renamed, so a crash cannot leave half a file.
  writeFileSync(`${file}.tmp`, JSON.stringify({ ...readSaved(), [clusterKey(t)]: jobs }), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

async function readListeners(t: AksTarget, newest: string | null): Promise<ArcLoggedJob[]> {
  const listeners = await kubeOrNull<{ items: KubeListener[] }>(t, "/apis/actions.github.com/v1alpha1/autoscalinglisteners");
  const range = newest ? `sinceTime=${new Date(Date.parse(newest) - OVERLAP_MS).toISOString()}` : `tailLines=${FIRST_READ_LINES}`;
  const logs = await Promise.all(
    (listeners?.items ?? []).map(async ({ metadata }) => {
      const pod = `/api/v1/namespaces/${metadata.namespace}/pods/${metadata.name}`;
      // Not there, or still starting: it has no log yet.
      const live = await kubeOrNull<{ status: { phase?: string } }>(t, pod);
      return live && live.status.phase !== "Pending" ? kubeText(t, `${pod}/log?${range}`) : "";
    }),
  );
  return logs.flatMap(parseListenerLog);
}

/** null when the run was deleted, or this GitHub sign-in cannot see its repository. */
function runJobs(repo: string, runId: string): Promise<GithubJob[] | null> {
  return githubFetch<{ jobs: GithubJob[] }>(`/repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=100`, { timeoutMs: GITHUB_TIMEOUT_MS }).then(
    (r) => r.jobs,
    (err: unknown) => {
      if (/GitHub API error 404/.test(message(err))) return null;
      throw err;
    },
  );
}

async function addResults(jobs: ArcLoggedJob[]): Promise<{ jobs: ArcLoggedJob[]; error: string | null }> {
  const done = new Map<string, ArcLoggedJob>();
  const open = jobs.filter((j) => !j.final);
  let error: string | null = null;
  // Stops at the first failure: the rest would fail the same way, and the next read tries again.
  for (let i = 0; i < open.length && !error; i += LOOKUPS_AT_ONCE) {
    await Promise.all(
      open.slice(i, i + LOOKUPS_AT_ONCE).map(async (job) => {
        try {
          done.set(job.id, withResult(job, await runJobs(job.repo!, job.runId!), Date.now()));
        } catch (err) {
          error = message(err);
        }
      }),
    );
  }
  return { jobs: jobs.map((j) => done.get(j.id) ?? (j.final ? j : { ...j, result: "unknown" })), error };
}

export function getArcJobs(t: AksTarget): Promise<ArcJobsView> {
  return memoize(`arc-jobs:${clusterKey(t)}`, JOBS_TTL_MS, async () => {
    const saved = readSaved()[clusterKey(t)] ?? [];
    let seen: ArcLoggedJob[] = [];
    let clusterError: string | null = null;
    try {
      seen = await readListeners(t, saved[0]?.startedAt ?? null);
    } catch (err) {
      clusterError = message(err);
    }
    const { jobs, error } = await addResults(mergeJobs(saved, seen));
    if (JSON.stringify(jobs) !== JSON.stringify(saved)) save(t, jobs);
    return { jobs, clusterError, githubError: error };
  });
}

/** Only for jobs in the list, so this cannot be used to read any other log. */
export async function getArcJobLog(t: AksTarget, id: string): Promise<{ text: string; cut: boolean }> {
  const job = readSaved()[clusterKey(t)]?.find((j) => j.id === id);
  if (!job?.logId) throw new Error("GitHub has no log for this job yet. It appears when the job ends.");
  const res = await fetch(`https://api.github.com/repos/${job.repo}/actions/jobs/${job.logId}/logs`, {
    headers: { Authorization: `Bearer ${await getGithubToken()}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "manual",
    signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
  });
  const location = res.headers.get("Location");
  if (res.status === 404 || res.status === 410) throw new Error("GitHub no longer has this log.");
  if (!location) throw new Error(`GitHub API error ${res.status} reading the log.`);
  // The address is signed and short-lived; it needs no sign-in and must not be sent ours.
  const file = await fetch(location, { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) });
  if (!file.ok) throw new Error(`The log could not be downloaded (HTTP ${file.status}).`);
  return readableLog(await file.text());
}
