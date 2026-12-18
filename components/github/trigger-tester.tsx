"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import type { WorkflowTriggers } from "@/lib/github/types";
import {
  describeCron,
  effectiveTypes,
  evaluateTrigger,
  listCrons,
  nextCronRuns,
  PR_DEFAULT_TYPES,
  type ConsideredPattern,
  type RefKind,
  type TriggerTone,
} from "@/lib/github/trigger-match";

const mono = "font-(family-name:--font-mono)";
const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--accent)/20";
const inputClass = cn(
  "rounded-lg border border-(--border) bg-(--bg-field) px-3 py-1.5 text-sm text-(--text-primary) placeholder:text-(--text-faint)",
  focusRing,
);
const labelClass = "block text-xs text-(--text-muted)";

/** Tinted panel per tone; `muted` is a recessed grey so it still reads as a box. */
const PANEL: Record<TriggerTone, string> = {
  success: "border-(--success)/30 bg-(--success-muted)",
  accent: "border-(--accent)/30 bg-(--accent-muted)",
  warn: "border-(--warn)/30 bg-(--warn-muted)",
  danger: "border-(--danger)/30 bg-(--danger-muted)",
  muted: "border-(--border) bg-(--bg-inset)",
};

const PANEL_TEXT: Record<TriggerTone, string> = {
  success: "text-(--success)",
  accent: "text-(--accent)",
  warn: "text-(--warn)",
  danger: "text-(--danger)",
  muted: "text-(--text-secondary)",
};

const PR_EVENTS = ["pull_request", "pull_request_target"];
const PR_TYPE_OPTIONS = [...PR_DEFAULT_TYPES, "closed", "edited", "labeled", "ready_for_review"];
const SAMPLE_FILE = "src/index.ts";

function Step({ label, value, tone }: { label: string; value: string; tone: TriggerTone }) {
  return (
    <div className={cn("vpc-pop flex min-w-0 items-baseline justify-between gap-3 rounded-xl border px-3 py-2", PANEL[tone])}>
      <p className={cn("shrink-0 text-[10px] font-semibold uppercase tracking-wide", tone === "muted" ? "text-(--text-muted)" : PANEL_TEXT[tone])}>
        {label}
      </p>
      <p className={cn("min-w-0 truncate text-right text-xs text-(--text-primary)", mono)} title={value}>
        {value}
      </p>
    </div>
  );
}

/** Vertical connector: the global `vpc-flow` dash line turned on its side. */
const Arrow = () => (
  <div className="flex h-4 items-center justify-center" aria-hidden>
    <div className="vpc-flow w-4 rotate-90" />
  </div>
);

function EmptyState({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="py-10 text-center">
      <p className="text-sm font-medium text-(--text-secondary)">{title}</p>
      <p className="mt-1 text-xs text-(--text-muted)">{hint}</p>
    </div>
  );
}

interface Preset {
  label: string;
  event: string;
  kind: RefKind;
  name: string;
  files?: string[];
}

function buildPresets(events: string[]): Preset[] {
  const hasPush = events.includes("push");
  const pr = events.find((e) => PR_EVENTS.includes(e));
  const codeEvent = hasPush ? "push" : pr;
  const presets: Preset[] = [];
  if (hasPush) presets.push({ label: "Push to main", event: "push", kind: "branch", name: "main", files: [SAMPLE_FILE] });
  if (pr) presets.push({ label: "PR into main", event: pr, kind: "branch", name: "main", files: [SAMPLE_FILE] });
  if (hasPush) presets.push({ label: "Push tag v1.2.3", event: "push", kind: "tag", name: "v1.2.3" });
  if (codeEvent) {
    presets.push({ label: "Docs-only change", event: codeEvent, kind: "branch", name: "main", files: ["README.md", "docs/intro.md"] });
  }
  if (hasPush) presets.push({ label: "Feature branch", event: "push", kind: "branch", name: "feature/login", files: [SAMPLE_FILE] });
  return presets;
}

function considerLabel(c: ConsideredPattern): string {
  if (c.deciding) return "decided";
  if (!c.evaluated) return "not checked";
  if (c.matches.length === 0) return "no match";
  if (c.filter.startsWith("paths")) return `matches ${c.matches.length} file${c.matches.length === 1 ? "" : "s"}`;
  return "matches";
}

export function TriggerTester({ triggers }: { triggers: WorkflowTriggers | null | undefined }) {
  if (!triggers) {
    return (
      <EmptyState
        title="Couldn't read the triggers from this workflow's YAML"
        hint="The file may be invalid, or too large to load in full. Check the YAML tab."
      />
    );
  }
  if (triggers.events.length === 0) {
    return <EmptyState title="This workflow has no triggers" hint="Its on: block is empty, so nothing starts it." />;
  }
  const crons = listCrons(triggers);
  return (
    <div className="space-y-6">
      <TesterBody triggers={triggers} />
      {crons.length > 0 && <ScheduleSection crons={crons} />}
    </div>
  );
}

function TesterBody({ triggers }: { triggers: WorkflowTriggers }) {
  const events = triggers.events.map((e) => e.event);
  const extraEvents = ["push", "pull_request"].filter((e) => !events.includes(e));
  const defaultActivity = (ev: string) => {
    const spec = triggers.events.find((e) => e.event === ev);
    return spec ? effectiveTypes(spec)?.[0] : PR_EVENTS.includes(ev) ? PR_DEFAULT_TYPES[0] : undefined;
  };

  const [event, setEvent] = useState(events[0]);
  const [refKind, setRefKind] = useState<RefKind>("branch");
  const [refName, setRefName] = useState("main");
  const [filesText, setFilesText] = useState(SAMPLE_FILE);
  const [activity, setActivity] = useState<string | undefined>(() => defaultActivity(events[0]));

  const spec = triggers.events.find((e) => e.event === event);
  const isPr = PR_EVENTS.includes(event);
  const types = spec ? effectiveTypes(spec) : isPr ? PR_DEFAULT_TYPES : undefined;
  const typeOptions = types ? [...new Set(isPr ? [...types, ...PR_TYPE_OPTIONS] : types)] : [];
  const usesRef = event === "push" || isPr || event === "workflow_run";
  const usesFiles = event === "push" || isPr;
  const kind: RefKind = event === "push" ? refKind : "branch";
  const changedFiles = filesText
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const hasPathFilter = !!(spec?.paths || spec?.pathsIgnore);
  const refInvalid = usesRef && refName.trim() === "";
  const filesInvalid = usesFiles && kind === "branch" && hasPathFilter && changedFiles.length === 0;

  const result = evaluateTrigger(triggers, {
    event,
    ref: { kind, name: refName.trim() },
    changedFiles,
    activityType: types ? activity : undefined,
  });
  const outcome = result.steps[result.steps.length - 1];
  const presets = buildPresets(events);

  function chooseEvent(next: string) {
    setEvent(next);
    setActivity(defaultActivity(next));
  }

  function applyPreset(p: Preset) {
    chooseEvent(p.event);
    setRefKind(p.kind);
    setRefName(p.name);
    if (p.files) setFilesText(p.files.join("\n"));
  }

  const refLabel = isPr ? "Base branch (the branch the PR merges into)" : event === "workflow_run" ? "Branch the other workflow ran on" : kind === "tag" ? "Tag name" : "Branch name";

  return (
    <section className="space-y-4" aria-labelledby="trigger-tester-title">
      <div>
        <h3 id="trigger-tester-title" className="text-[13px] font-medium text-(--text-primary)">
          Trigger tester
        </h3>
        <p className="mt-0.5 text-xs text-(--text-muted)">
          Pick an event, a branch or tag, and the files that changed. See step by step whether GitHub would start this workflow, and why.
        </p>
      </div>

      <div className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className={labelClass}>
            Event
            <select value={event} onChange={(e) => chooseEvent(e.target.value)} className={cn(inputClass, "mt-1 block w-48")}>
              <optgroup label="In this workflow">
                {events.map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </optgroup>
              {extraEvents.length > 0 && (
                <optgroup label="Not in this workflow">
                  {extraEvents.map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          {typeOptions.length > 0 && (
            <label className={labelClass}>
              Activity type
              <select value={activity ?? ""} onChange={(e) => setActivity(e.target.value)} className={cn(inputClass, "mt-1 block w-40")}>
                {typeOptions.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {usesRef ? (
          <div className="flex flex-wrap items-end gap-3">
            {event === "push" && (
              <label className={labelClass}>
                Pushed to
                <select value={refKind} onChange={(e) => setRefKind(e.target.value as RefKind)} className={cn(inputClass, "mt-1 block w-28")}>
                  <option value="branch">Branch</option>
                  <option value="tag">Tag</option>
                </select>
              </label>
            )}
            <label className={cn(labelClass, "min-w-0 flex-1")}>
              {refLabel}
              <input
                value={refName}
                onChange={(e) => setRefName(e.target.value)}
                spellCheck={false}
                aria-invalid={refInvalid}
                placeholder={kind === "tag" ? "v1.2.3" : "main"}
                className={cn(inputClass, mono, "mt-1 block w-full", refInvalid && "border-(--danger)/50")}
              />
            </label>
          </div>
        ) : (
          <p className="text-xs text-(--text-muted)">The branch and the changed files do not matter for this event.</p>
        )}

        {usesFiles && (
          <label className={labelClass}>
            Changed files
            <textarea
              value={filesText}
              onChange={(e) => setFilesText(e.target.value)}
              rows={3}
              spellCheck={false}
              aria-invalid={filesInvalid}
              aria-describedby="trigger-files-hint"
              placeholder={"src/index.ts\ndocs/intro.md"}
              className={cn(inputClass, mono, "mt-1 block w-full resize-y text-xs", filesInvalid && "border-(--danger)/50")}
            />
            <span id="trigger-files-hint" className="mt-1 block text-[11px] text-(--text-faint)">
              One path per line, from the repository root.{kind === "tag" && " GitHub does not check path filters for tag pushes."}
            </span>
          </label>
        )}

        {presets.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Presets">
            <span className="mr-1 text-[11px] text-(--text-muted)">Try</span>
            {presets.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => applyPreset(p)}
                className={cn(
                  "rounded-lg border border-(--border) bg-(--bg-surface) px-2.5 py-1 text-xs text-(--text-secondary) hover:border-(--accent)/50 hover:text-(--accent)",
                  focusRing,
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-3">
        <ol className="flex flex-col" aria-label="How GitHub decides">
          {result.steps.map((s, i) => (
            <li key={s.id}>
              {i > 0 && <Arrow />}
              <Step label={s.label} value={s.value} tone={s.tone} />
            </li>
          ))}
        </ol>
        <p role="status" className={cn("rounded-lg border px-3 py-2 text-xs font-medium", PANEL[outcome.tone], PANEL_TEXT[outcome.tone])}>
          {result.verdict}
        </p>
        {result.considered.length > 0 && (
          <details>
            <summary className={cn("cursor-pointer rounded text-xs font-medium text-(--text-secondary) hover:text-(--accent)", focusRing)}>
              Every filter pattern considered ({result.considered.length})
            </summary>
            <ul className={cn("mt-2 space-y-1 text-[11px]", mono)}>
              {result.considered.map((c) => (
                <li
                  key={`${c.filter}-${c.pattern}`}
                  className={cn(
                    "flex items-center justify-between gap-3 rounded-lg px-2 py-1",
                    c.deciding && "bg-(--accent-muted) text-(--accent)",
                    !c.deciding && (!c.evaluated || c.matches.length === 0) && "text-(--text-faint)",
                  )}
                  title={c.matches.length > 0 ? `Matches: ${c.matches.join(", ")}` : undefined}
                >
                  <span className="min-w-0 truncate">
                    <span className="mr-2 text-(--text-muted)">{c.filter}</span>
                    {c.pattern}
                  </span>
                  <span className="shrink-0 font-(family-name:--font-sans)">{considerLabel(c)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
    </section>
  );
}

// ─── Schedule preview ─────────────────────────────────────────────────────────

function fromNow(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins < 1) return "in under a minute";
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `in ${hours}h${mins % 60 ? ` ${mins % 60}m` : ""}`;
  const days = Math.floor(hours / 24);
  return `in ${days}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
}

const localFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

function ScheduleSection({ crons }: { crons: string[] }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  return (
    <section className="space-y-3" aria-labelledby="schedule-title">
      <div>
        <h3 id="schedule-title" className="text-[13px] font-medium text-(--text-primary)">
          Schedule
        </h3>
        <p className="mt-0.5 text-xs text-(--text-muted)">
          GitHub may start scheduled runs late when it is busy, most often at the start of each hour. The shortest gap between runs is 5 minutes.
        </p>
      </div>
      {crons.map((expr, i) => {
        const runs = nextCronRuns(expr, new Date(now), 5);
        return (
          <div key={`${expr}-${i}`} className="rounded-lg border border-(--border-hairline) bg-(--bg-surface) p-3">
            <div className="flex flex-wrap items-center gap-2">
              <code className={cn("rounded border border-(--border-subtle) bg-(--bg-muted) px-1.5 py-0.5 text-[11px] text-(--text-secondary)", mono)}>
                {expr}
              </code>
              <span className={cn("text-xs", runs.length ? "text-(--text-primary)" : "text-(--danger)")}>{describeCron(expr)}</span>
            </div>
            {runs.length > 0 && (
              <ol className="mt-2 space-y-1" aria-label={`Next ${runs.length} runs`}>
                {runs.map((d) => (
                  <li key={d.getTime()} className="flex items-baseline justify-between gap-3 text-[11px]">
                    <time dateTime={d.toISOString()} className="text-(--text-primary)">
                      {localFormat.format(d)}
                    </time>
                    <span className={cn("text-(--text-muted) tabular-nums", mono)}>{d.toISOString().slice(0, 16).replace("T", " ")} UTC</span>
                    <span className={cn("ml-auto text-(--text-faint) tabular-nums", mono)}>{fromNow(d.getTime() - now)}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
    </section>
  );
}
