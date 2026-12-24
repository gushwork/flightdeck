"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Skeleton } from "@/components/layout/loading-skeleton";
import { LOG_LINES, MAX_JOBS } from "@/lib/arc/job-log";
import type { ArcJobsView, ArcLoggedJob } from "@/lib/arc/types";
import { AKS_API, call, message } from "./aks-api";
import { JobResultFilter, RunnerJobRow, type JobFilter } from "./runner-job-row";
import { focusRing, mono, secondaryButton } from "./runner-ui";

const POLL_MS = 15_000;
const PAGE = 15;
const EMPTY: Record<JobFilter, string> = {
  all: "No jobs yet. Each one appears here when a runner takes it.",
  failure: "No failed jobs.",
  success: "No jobs have succeeded yet.",
};

function JobLog({ job }: { job: ArcLoggedJob }) {
  const [log, setLog] = useState<{ text: string; cut: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLPreElement>(null);
  useEffect(() => {
    let cancelled = false;
    call<{ text: string; cut: boolean }>(`${AKS_API}/jobs/log?id=${encodeURIComponent(job.id)}`).then(
      (d) => !cancelled && setLog(d),
      (err: unknown) => !cancelled && setError(message(err)),
    );
    return () => {
      cancelled = true;
    };
  }, [job.id]);
  // What went wrong is at the end.
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log]);

  return (
    <div className="mt-3 space-y-2">
      {error && <p role="alert" className="text-xs text-(--danger)">{error}</p>}
      {!log && !error && <Skeleton className="h-40" />}
      {log && (
        <pre
          ref={box}
          tabIndex={0}
          aria-label={`Log of ${job.name ?? "this job"}`}
          className={`max-h-96 overflow-auto rounded-lg border border-(--border-hairline) bg-(--bg-muted) p-3 text-[11px] leading-relaxed whitespace-pre-wrap wrap-anywhere text-(--text-secondary) ${mono} ${focusRing}`}
        >
          {log.text || "This job wrote nothing."}
        </pre>
      )}
      <p className="text-[11px] text-(--text-muted)">
        {log?.cut && `These are the last ${LOG_LINES.toLocaleString("en")} lines. `}
        <a
          href={`https://github.com/${job.repo}/actions/runs/${job.runId}/job/${job.logId}`}
          target="_blank"
          rel="noopener noreferrer"
          className={`rounded underline hover:text-(--accent) ${focusRing}`}
        >
          Open this job on GitHub
        </a>
      </p>
    </div>
  );
}

export function AksJobs() {
  const [view, setView] = useState<ArcJobsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<JobFilter>("all");
  const [shown, setShown] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await call<ArcJobsView>(`${AKS_API}/jobs`));
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  }, []);
  useEffect(() => {
    const tick = () => document.visibilityState === "visible" && void load();
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [load]);

  const all = view?.jobs ?? [];
  const jobs = filter === "all" ? all : all.filter((j) => j.result === filter);
  const problem = error ?? view?.clusterError;

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-(--text-primary)">Jobs log</h2>
        {all.length > 0 && <JobResultFilter jobs={all} value={filter} onChange={(f) => (setFilter(f), setShown(PAGE))} />}
      </div>
      {problem && <p className="text-xs text-(--danger)">New jobs could not be read: {problem}</p>}
      {view?.githubError && <p className="text-xs text-(--warn)">Some results could not be read from GitHub: {view.githubError}</p>}

      {!view && !error && <Skeleton className="h-64 rounded-xl" />}
      {view && jobs.length === 0 && (
        <p className="rounded-xl border border-(--border-hairline) bg-(--bg-elevated) px-5 py-6 text-sm text-(--text-muted)">{EMPTY[filter]}</p>
      )}
      {jobs.length > 0 && (
        <ul className="divide-y divide-(--border-hairline) overflow-hidden rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
          {jobs.slice(0, shown).map((job) => (
            <RunnerJobRow
              key={job.id}
              job={job}
              action={
                job.logId && (
                  <button
                    type="button"
                    aria-expanded={open === job.id}
                    onClick={() => setOpen(open === job.id ? null : job.id)}
                    className={`mt-1 rounded underline hover:text-(--accent) ${focusRing}`}
                  >
                    {open === job.id ? "Hide log" : "View log"}
                  </button>
                )
              }
            >
              {open === job.id && <JobLog job={job} />}
            </RunnerJobRow>
          ))}
        </ul>
      )}
      {jobs.length > shown && (
        <button type="button" onClick={() => setShown(shown + PAGE)} className={secondaryButton}>
          Show {Math.min(PAGE, jobs.length - shown)} more of {jobs.length - shown}
        </button>
      )}
      {view && (
        <p className="text-[11px] text-(--text-muted)">
          Flightdeck keeps the newest {MAX_JOBS} jobs on this computer. If it was closed while the runner set restarted, some jobs are only in{" "}
          <Link href="/github/runs" className={`rounded underline hover:text-(--accent) ${focusRing}`}>
            All runs
          </Link>
          .
        </p>
      )}
    </section>
  );
}
