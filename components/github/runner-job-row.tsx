import type { ReactNode } from "react";
import type { RunConclusion, RunStatus } from "@/lib/github/types";
import type { RunnerJob, RunnerJobResult } from "@/lib/runner/types";
import { cn } from "@/lib/utils";
import { ElapsedTimer, EventBadge, StatusIcon, formatDuration, relativeTime } from "./run-utils";
import { focusRing, mono } from "./runner-ui";

function iconFor(result: RunnerJobResult): { status: RunStatus; conclusion: RunConclusion } {
  switch (result) {
    case "running":
      return { status: "in_progress", conclusion: null };
    case "success":
    case "failure":
    case "cancelled":
    case "skipped":
      return { status: "completed", conclusion: result };
    default:
      return { status: "completed", conclusion: null };
  }
}

function shortRef(ref: string | null): string | null {
  return ref ? ref.replace(/^refs\/(heads|tags)\//, "") : null;
}

/** One job on a self-hosted runner. `action` goes under its time, `children` below the whole row. */
export function RunnerJobRow({ job, action, children }: { job: RunnerJob; action?: ReactNode; children?: ReactNode }) {
  const { status, conclusion } = iconFor(job.result);
  const runUrl = job.repo && job.runId ? `https://github.com/${job.repo}/actions/runs/${job.runId}` : null;
  const ref = shortRef(job.ref);

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="flex min-w-0 grow basis-48 items-start gap-3">
          <div className="mt-0.5 shrink-0">
            <StatusIcon status={status} conclusion={conclusion} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="truncate text-sm font-medium text-(--text-primary)">{job.name ?? "Unnamed job"}</span>
              {job.event && <EventBadge event={job.event} />}
              {job.result === "unknown" && <span className="text-[11px] text-(--text-faint)">no result logged</span>}
            </div>
            <div className="mt-0.5 truncate text-xs text-(--text-muted)">
              {job.workflow ?? "workflow unavailable"}
              {job.runNumber && ` · #${job.runNumber}`}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] wrap-anywhere text-(--text-muted)">
              {job.repo &&
                (runUrl ? (
                  <a href={runUrl} target="_blank" rel="noopener noreferrer" className={`${mono} hover:text-(--accent) ${focusRing}`}>
                    {job.repo} ↗
                  </a>
                ) : (
                  <span className={mono}>{job.repo}</span>
                ))}
              {ref && <span className={mono}>{ref}</span>}
              {job.actor && <span>{job.actor}</span>}
              {job.runner && (
                <span className="inline-flex items-center gap-1" title={`Ran on ${job.runner}`}>
                  <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
                    <rect x="2" y="2.5" width="12" height="4.5" rx="1" />
                    <rect x="2" y="9" width="12" height="4.5" rx="1" />
                    <path d="M4.5 4.75h.01M4.5 11.25h.01" strokeLinecap="round" strokeWidth="2" />
                  </svg>
                  <span className="sr-only">Ran on </span>
                  <span className={mono}>{job.runner}</span>
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="ml-auto shrink-0 text-right text-xs text-(--text-muted)">
          <div className={`${mono} tabular-nums text-(--text-secondary)`}>
            {job.result === "running" && job.startedAt ? (
              <ElapsedTimer startedAt={job.startedAt} />
            ) : job.durationSec !== null ? (
              formatDuration(job.durationSec)
            ) : (
              "—"
            )}
          </div>
          <div className="mt-0.5" title={job.startedAt ?? undefined}>
            {job.startedAt ? relativeTime(job.startedAt) : "—"}
          </div>
          {action}
        </div>
      </div>
      {children}
    </li>
  );
}

export type JobFilter = "all" | "failure" | "success";
const FILTERS: Record<JobFilter, string> = { all: "All", failure: "Failed", success: "Succeeded" };

export function JobResultFilter({ jobs, value, onChange }: { jobs: RunnerJob[]; value: JobFilter; onChange: (f: JobFilter) => void }) {
  return (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by result">
      {(Object.keys(FILTERS) as JobFilter[]).map((f) => (
        <button
          key={f}
          type="button"
          onClick={() => onChange(f)}
          aria-pressed={value === f}
          className={cn(
            "flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
            focusRing,
            value === f
              ? "border-(--accent)/40 bg-(--accent-muted) text-(--accent)"
              : "border-(--border-hairline) bg-(--bg-elevated) text-(--text-secondary) hover:bg-(--bg-hover)",
          )}
        >
          {FILTERS[f]}
          <span className={`${mono} tabular-nums opacity-70`}>{f === "all" ? jobs.length : jobs.filter((j) => j.result === f).length}</span>
        </button>
      ))}
    </div>
  );
}
