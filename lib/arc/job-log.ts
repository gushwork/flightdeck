/** Pure: the ARC listener's log and GitHub's job results → the jobs log on the AKS runners page. */
import type { RunnerJobResult } from "@/lib/runner/types";
import type { ArcLoggedJob } from "./types";

export const MAX_JOBS = 500;
export const LOG_LINES = 1000;
/** GitHub can list a new job a moment late. After this long, a job it does not list is not coming. */
const LISTED_WITHIN_MS = 60 * 60_000;

const FIELD = /(\w+)=("(?:[^"\\]|\\.)*"|\S*)/g;
const NAME = /^[\w.-]+$/;

/** One job as GitHub's API returns it. */
export interface GithubJob {
  id: number;
  name: string;
  workflow_name: string | null;
  runner_name: string | null;
  run_attempt: number;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

function unquote(value: string): string {
  if (!value.startsWith('"')) return value;
  try {
    return JSON.parse(value) as string;
  } catch {
    return value.slice(1, -1);
  }
}

/** The listener writes one "Updating job info" line when a runner takes a job, and nothing about how the job ended. */
export function parseListenerLog(text: string): ArcLoggedJob[] {
  return text.split("\n").flatMap((line) => {
    if (!line.includes('msg="Updating job info')) return [];
    const f: Partial<Record<string, string>> = Object.fromEntries([...line.matchAll(FIELD)].map(([, k, v]) => [k, unquote(v)]));
    const started = new Date(f.time ?? "");
    // The repository and run number end up in GitHub API paths.
    if (!f.runnerName || !NAME.test(f.ownerName ?? "") || !NAME.test(f.repoName ?? "") || !/^\d+$/.test(f.workflowRunId ?? "") || Number.isNaN(started.getTime())) return [];
    const [file, ref] = (f.workflowRef ?? "").split("@");
    return [
      {
        id: f.runnerName,
        name: f.jobDisplayName || null,
        repo: `${f.ownerName}/${f.repoName}`,
        workflow: file.split("/").pop() || null,
        runId: f.workflowRunId!,
        runNumber: null,
        runAttempt: null,
        event: null,
        ref: ref || null,
        sha: null,
        actor: null,
        result: "running",
        startedAt: started.toISOString(),
        completedAt: null,
        durationSec: null,
        runner: f.runnerName,
        logId: null,
        final: false,
      },
    ];
  });
}

/** Newest first. A saved job wins over the same job read again, because it may already have its result. */
export function mergeJobs(saved: ArcLoggedJob[], seen: ArcLoggedJob[]): ArcLoggedJob[] {
  const byId = new Map([...seen, ...saved].map((j) => [j.id, j]));
  return [...byId.values()].sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "")).slice(0, MAX_JOBS);
}

function toResult(conclusion: string | null): RunnerJobResult {
  if (conclusion === "success" || conclusion === "cancelled" || conclusion === "skipped") return conclusion;
  return conclusion === "failure" || conclusion === "timed_out" ? "failure" : "unknown";
}

/** `listed` = the jobs of this job's run, or null when GitHub no longer has the run. */
export function withResult(job: ArcLoggedJob, listed: GithubJob[] | null, now: number): ArcLoggedJob {
  const match = listed?.find((g) => g.runner_name === job.runner);
  if (!match) {
    const gone = !listed || now - Date.parse(job.startedAt ?? "") > LISTED_WITHIN_MS;
    return gone ? { ...job, result: "unknown", final: true } : { ...job, result: "running" };
  }
  const startedAt = match.started_at ?? job.startedAt;
  const known: ArcLoggedJob = { ...job, result: "running", name: match.name, workflow: match.workflow_name ?? job.workflow, runAttempt: String(match.run_attempt), startedAt };
  if (match.status !== "completed") return known;
  const seconds = Math.round((Date.parse(match.completed_at ?? "") - Date.parse(startedAt ?? "")) / 1000);
  return {
    ...known,
    result: toResult(match.conclusion),
    completedAt: match.completed_at,
    durationSec: Number.isFinite(seconds) ? Math.max(0, seconds) : null,
    logId: match.id,
    final: true,
  };
}

/** The end of a job's log without the parts only GitHub's own viewer uses: timestamps, colour codes and group markers. */
export function readableLog(raw: string): { text: string; cut: boolean } {
  const lines = raw
    .replace(/^\uFEFF/, "")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""))
    .filter((l) => l !== "##[endgroup]")
    .map((l) => l.replace(/^##\[(error|warning)\]/, (_, kind: string) => (kind === "error" ? "Error: " : "Warning: ")).replace(/^##\[\w+\]/, ""));
  while (lines.at(-1) === "") lines.pop();
  return { text: lines.slice(-LOG_LINES).join("\n"), cut: lines.length > LOG_LINES };
}
