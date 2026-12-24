"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { relativeTime } from "@/components/github/run-utils";
import { Skeleton } from "@/components/layout/loading-skeleton";
import { azureWorking } from "@/lib/arc/manage-plan";
import type { AksClusterOption, ArcAction, ArcRunner, ArcRunnerState, ArcSnapshot, ManageAction } from "@/lib/arc/types";
import { cn } from "@/lib/utils";
import { AKS_API, call, message } from "./aks-api";
import { AksCapacity } from "./aks-capacity";
import { AksCluster } from "./aks-cluster";
import type { Manage } from "./aks-fields";
import { InfoLegend } from "./aks-info";
import { AksJobs } from "./aks-jobs";
import { AksNodes } from "./aks-nodes";
import { AksRunnerSet, type ArcAct } from "./aks-runner-set";
import { dangerButton, focusRing, mono, primaryButton, secondaryButton } from "./runner-ui";

const POLL_ACTIVE_MS = 8_000;
const POLL_IDLE_MS = 15_000;

const VIEWS = [
  { id: "runners", label: "Runners" },
  { id: "nodes", label: "Nodes" },
  { id: "cluster", label: "Cluster" },
] as const;
type View = (typeof VIEWS)[number]["id"];

const STATE: Record<ArcRunnerState, { label: string; color: string }> = {
  busy: { label: "Running a job", color: "var(--accent)" },
  idle: { label: "Ready", color: "var(--success)" },
  starting: { label: "Starting", color: "var(--text-muted)" },
  finishing: { label: "Finishing", color: "var(--text-muted)" },
  failed: { label: "Failed", color: "var(--danger)" },
};

const write = (method: "POST" | "PUT", body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function summary(s: ArcSnapshot): { text: string; color: string } {
  if (!s.cluster.running) return { text: s.cluster.provisioning === "Creating" ? "The cluster is being created" : "The cluster is stopped", color: "var(--warn)" };
  const count = (state: ArcRunnerState) => s.runners.filter((r) => r.state === state).length;
  if (count("failed")) return { text: `${count("failed")} failed to start`, color: "var(--danger)" };
  if (s.steps.some((x) => !x.done)) return { text: "Setup is not finished", color: "var(--warn)" };
  const busy = count("busy");
  if (busy) return { text: `Running ${busy} ${busy === 1 ? "job" : "jobs"}`, color: "var(--accent)" };
  return s.sets.every((x) => x.paused) ? { text: "Paused", color: "var(--warn)" } : { text: "Waiting for jobs", color: "var(--success)" };
}

/** Setup really is a sequence: each step needs the one before it. Gone once everything works. */
function SetupSteps({ snapshot }: { snapshot: ArcSnapshot }) {
  const next = snapshot.steps.findIndex((s) => !s.done);
  if (next === -1) return null;
  return (
    <section className="rounded-xl border border-(--border-hairline) bg-(--bg-elevated) p-5 shadow-sm">
      <h2 className="text-sm font-semibold text-(--text-primary)">
        {snapshot.steps.filter((s) => s.done).length} of {snapshot.steps.length} setup steps done
      </h2>
      <ol className="mt-4 space-y-3">
        {snapshot.steps.map((s, i) => (
          <li key={s.id} className="flex gap-3" aria-current={i === next ? "step" : undefined}>
            <span
              className={cn(
                "mt-px flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium",
                s.done ? "bg-(--success-muted) text-(--success)" : i === next ? "bg-(--accent) text-white" : "bg-(--bg-muted) text-(--text-muted)",
              )}
            >
              {s.done ? (
                <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" role="img" aria-label="Done">
                  <path d="M2.5 6.5l2.5 2.5 4.5-5.5" />
                </svg>
              ) : (
                i + 1
              )}
            </span>
            <div className="min-w-0">
              <p className={cn("text-sm", s.done || i === next ? "text-(--text-primary)" : "text-(--text-muted)")}>{s.label}</p>
              <p className="text-xs text-(--text-muted)">{s.detail}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function RunnerRow({ runner, node, pending, act }: { runner: ArcRunner; node: number; pending: string | null; act: ArcAct }) {
  const state = STATE[runner.state];
  const removeKey = `remove:${runner.namespace}/${runner.name}`;
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-5 py-3">
      <div className="min-w-0 grow basis-48 space-y-0.5 wrap-anywhere">
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm text-(--text-primary)">
          {runner.job ? (
            runner.job.runUrl ? (
              <a href={runner.job.runUrl} target="_blank" rel="noreferrer" className={`rounded font-medium hover:text-(--accent) hover:underline ${focusRing}`}>
                {runner.job.name}
              </a>
            ) : (
              <span className="font-medium">{runner.job.name}</span>
            )
          ) : (
            <span className={mono}>{runner.name}</span>
          )}
          {runner.job?.repo && <span className="text-xs text-(--text-muted)">{runner.job.repo}</span>}
        </p>
        {runner.reason ? (
          <p className={cn("text-xs", runner.state === "failed" ? "text-(--danger)" : "text-(--warn)")}>{runner.reason}</p>
        ) : (
          <p className="text-xs text-(--text-muted)">
            {runner.job && <span className={mono}>{runner.name} </span>}
            {node > 0 ? `on node ${node}` : "waiting for a node"}
            {runner.startedAt && `, started ${relativeTime(runner.startedAt)}`}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="inline-flex items-center gap-1.5 text-xs text-(--text-secondary)">
          <span className="h-2 w-2 rounded-full" style={{ backgroundColor: state.color }} aria-hidden />
          {state.label}
        </span>
        {runner.state === "failed" && (
          <button
            type="button"
            disabled={pending !== null}
            onClick={() => void act({ action: "remove-failed", namespace: runner.namespace, runner: runner.name }, removeKey)}
            className={dangerButton}
          >
            {pending === removeKey ? "Removing…" : "Remove"}
          </button>
        )}
      </div>
    </li>
  );
}

function ClusterPicker({ onPicked }: { onPicked: () => void }) {
  const [clusters, setClusters] = useState<AksClusterOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    call<{ clusters: AksClusterOption[] }>(`${AKS_API}/config`).then(
      (d) => !cancelled && setClusters(d.clusters),
      (err: unknown) => !cancelled && setError(message(err)),
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <section className="rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
      <div className="px-5 pb-3 pt-5">
        <h2 className="text-sm font-semibold text-(--text-primary)">Choose the cluster your runners use</h2>
        <p className="mt-0.5 text-xs text-(--text-muted)">These are the AKS clusters your Azure sign-in can see.</p>
      </div>
      {error && <p className="px-5 pb-5 text-xs text-(--danger)">{error}</p>}
      {!clusters && !error && <Skeleton className="mx-5 mb-5 h-12" />}
      {clusters?.length === 0 && (
        <p className="px-5 pb-5 text-sm text-(--text-secondary)">No AKS clusters found. Create one in Azure, or switch subscription with az account set.</p>
      )}
      <ul className="divide-y divide-(--border-hairline)">
        {clusters?.map((c) => {
          const id = `${c.resourceGroup}/${c.cluster}`;
          return (
            <li key={id} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
              <div>
                <p className={`text-sm text-(--text-primary) ${mono}`}>{c.cluster}</p>
                <p className="text-xs text-(--text-muted)">
                  {c.resourceGroup}, {c.location}
                </p>
              </div>
              <button
                type="button"
                disabled={saving !== null}
                onClick={() => {
                  setSaving(id);
                  setError(null);
                  call(`${AKS_API}/config`, write("PUT", { resourceGroup: c.resourceGroup, cluster: c.cluster }))
                    .then(onPicked, (err: unknown) => setError(message(err)))
                    .finally(() => setSaving(null));
                }}
                className={primaryButton}
              >
                {saving === id ? "Connecting…" : "Use this cluster"}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function ViewTabs({ view }: { view: View }) {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <nav role="tablist" aria-label="AKS views" className="flex flex-wrap gap-1 border-b border-(--border-hairline)">
      {VIEWS.map((v) => (
        <button
          key={v.id}
          role="tab"
          type="button"
          aria-selected={view === v.id}
          onClick={() => router.replace(v.id === "runners" ? pathname : `${pathname}?view=${v.id}`, { scroll: false })}
          className={cn(
            "-mb-px shrink-0 border-b-2 px-3 py-2 text-sm transition-colors",
            focusRing,
            view === v.id ? "border-(--accent) font-medium text-(--text-primary)" : "border-transparent text-(--text-muted) hover:text-(--text-primary)",
          )}
        >
          {v.label}
        </button>
      ))}
    </nav>
  );
}

export function AksRunners() {
  const wanted = useSearchParams().get("view");
  const view: View = VIEWS.find((v) => v.id === wanted)?.id ?? "runners";
  // undefined = not loaded yet; null = no cluster chosen.
  const [snapshot, setSnapshot] = useState<ArcSnapshot | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<string | null>(null);
  // Only the newest request may update the page, so a slow poll cannot undo a change you just made.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setLoading(true);
    try {
      const data = await call<{ snapshot: ArcSnapshot | null }>(AKS_API);
      if (mine !== latest.current) return;
      setSnapshot(data.snapshot);
      setLoadError(null);
    } catch (err) {
      if (mine === latest.current) setLoadError(message(err));
    } finally {
      if (mine === latest.current) setLoading(false);
    }
  }, []);

  const working = snapshot ? azureWorking(snapshot.cluster) : null;
  const active = working !== null || snapshot?.runners.some((r) => r.state !== "idle") || snapshot?.steps.some((s) => !s.done);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);
  const choosing = snapshot === null;
  useEffect(() => {
    if (choosing) return;
    const tick = () => document.visibilityState === "visible" && void load();
    const timer = setInterval(tick, active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [active, load, choosing]);

  const act: ArcAct = useCallback(
    async (action: ArcAction, key: string) => {
      setPending(key);
      setActionError(null);
      try {
        await call(AKS_API, write("POST", action));
        await load();
        return true;
      } catch (err) {
        setActionError(message(err));
        return false;
      } finally {
        setPending(null);
      }
    },
    [load],
  );

  const manage: Manage = useCallback(
    async (action: ManageAction, key: string) => {
      setPending(key);
      try {
        await call(`${AKS_API}/manage`, write("POST", action));
        await load();
        return null;
      } catch (err) {
        return message(err);
      } finally {
        setPending(null);
      }
    },
    [load],
  );

  const state = snapshot ? summary(snapshot) : null;
  const space = snapshot?.slot ? snapshot.nodes.reduce((n, x) => n + x.fits + x.runners.length, 0) : null;
  const nodeNumber = new Map(snapshot?.nodes.map((n, i) => [n.name, i + 1]));

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-(family-name:--font-display) text-2xl font-medium text-(--text-primary)">AKS runners</h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-(--text-muted)" aria-live="polite">
            {state && snapshot ? (
              <>
                <span className="h-2 w-2 rounded-full" style={{ backgroundColor: state.color }} aria-hidden />
                <span className="font-medium text-(--text-primary)">{state.text}</span>{" "}
                <span>
                  on <span className={mono}>{snapshot.cluster.cluster}</span> in {snapshot.cluster.location}
                </span>
              </>
            ) : snapshot === undefined && !loadError ? (
              "Connecting to the cluster…"
            ) : null}
          </p>
        </div>
        {snapshot !== null && (
          <button type="button" onClick={() => void load()} disabled={loading} className={secondaryButton}>
            {loading ? "Loading…" : "Refresh"}
          </button>
        )}
      </header>

      {loadError && (
        <div className="rounded-lg border border-(--danger)/30 bg-(--danger-muted) px-4 py-3 text-xs text-(--danger)">
          {loadError}
          {snapshot && ` Showing what was read ${relativeTime(snapshot.collectedAt)}.`}
        </div>
      )}
      {actionError && <p role="alert" className="text-xs text-(--danger)">{actionError}</p>}

      {snapshot === undefined && !loadError && (
        <div className="space-y-4" aria-hidden>
          <Skeleton className="h-56 rounded-xl" />
          <Skeleton className="h-32 rounded-xl" />
        </div>
      )}
      {snapshot === null && <ClusterPicker onPicked={() => void load()} />}

      {snapshot && (
        <div className="space-y-3">
          <ViewTabs view={view} />
          <InfoLegend />
        </div>
      )}
      {working && (
        <p role="status" className="rounded-lg bg-(--accent-muted) px-4 py-3 text-xs text-(--text-secondary)">
          <span className="font-medium text-(--text-primary)">Azure is working on the cluster ({working.toLowerCase()}).</span> This can take several minutes. Other Azure
          changes have to wait until it is done.
        </p>
      )}
      {snapshot && view === "nodes" && <AksNodes snapshot={snapshot} pending={pending} manage={manage} />}
      {snapshot && view === "cluster" && <AksCluster snapshot={snapshot} pending={pending} manage={manage} />}

      {snapshot && view === "runners" && (
        <>
          <SetupSteps snapshot={snapshot} />
          {snapshot.nodes.length > 0 && <AksCapacity snapshot={snapshot} />}

          {snapshot.relabelling.map((r) => (
            <div key={`${r.namespace}/${r.set}`} className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-(--warn-muted) px-4 py-3 text-xs text-(--text-secondary)">
              <p>
                <span className="font-medium text-(--text-primary)">{r.set} is being registered again with its new labels.</span> This normally takes less than a minute.
              </p>
              <button
                type="button"
                disabled={pending !== null}
                onClick={() => void act({ action: "finish-labels", namespace: r.namespace, set: r.set }, `finish:${r.namespace}/${r.set}`)}
                className={secondaryButton}
              >
                {pending === `finish:${r.namespace}/${r.set}` ? "Finishing…" : "Finish"}
              </button>
            </div>
          ))}

          {snapshot.sets.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-semibold text-(--text-primary)">Runner sets</h2>
              {snapshot.githubError && (
                <p className="text-xs text-(--warn)">Could not check GitHub for other runners with the same labels: {snapshot.githubError}</p>
              )}
              <ul className="divide-y divide-(--border-hairline) rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
                {snapshot.sets.map((s) => (
                  <AksRunnerSet
                    key={`${s.namespace}/${s.name}`}
                    set={s}
                    runners={snapshot.runners.filter((r) => r.set === s.name && r.namespace === s.namespace)}
                    outside={snapshot.outsideLabels}
                    space={space}
                    snapshot={snapshot}
                    pending={pending}
                    manage={manage}
                    act={act}
                  />
                ))}
              </ul>
            </section>
          )}

          {snapshot.sets.length > 0 && (
            <section className="space-y-3">
              <h2 className="text-sm font-semibold text-(--text-primary)">Runners now</h2>
              {snapshot.runners.length > 0 ? (
                <ul className="divide-y divide-(--border-hairline) rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
                  {snapshot.runners.map((r) => (
                    <RunnerRow key={`${r.namespace}/${r.name}`} runner={r} node={nodeNumber.get(r.node ?? "") ?? 0} pending={pending} act={act} />
                  ))}
                </ul>
              ) : (
                <p className="rounded-xl border border-(--border-hairline) bg-(--bg-elevated) px-5 py-6 text-sm text-(--text-muted)">
                  No runners right now. One starts when a job asks for the labels above.
                </p>
              )}
            </section>
          )}

          {snapshot.sets.length > 0 && <AksJobs />}
        </>
      )}

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-(--border-hairline) pt-4 text-xs text-(--text-muted)">
        <p>
          This page only controls the cluster. Your runner VMs are on the{" "}
          <Link href="/github/runner" className={`rounded underline hover:text-(--accent) ${focusRing}`}>
            Runner
          </Link>{" "}
          page.
        </p>
        {snapshot && (
          <button
            type="button"
            onClick={() =>
              void call(`${AKS_API}/config`, write("PUT", { cluster: null })).then(load, (err: unknown) => setActionError(message(err)))
            }
            className={`rounded underline hover:text-(--accent) ${focusRing}`}
          >
            Use another cluster
          </button>
        )}
      </footer>
    </div>
  );
}
