"use client";

import { useId, useState } from "react";
import { MAX_LIMIT, limitsError, relabelError, sharedWith } from "@/lib/arc/parse";
import type { ArcAction, ArcRunner, ArcRunnerSet, SharedLabel } from "@/lib/arc/types";
import { hostedLabels, parseLabels } from "@/lib/runner/fleet-plan";
import type { ManageProps } from "./aks-fields";
import { DowntimeNote, Explained, InfoTip } from "./aks-info";
import { AksRunnerSettings, CopyHelmValues, sizeText } from "./aks-runner-settings";
import { HostedLabelWarning, Labels, focusRing, inputClass, mono, primaryButton, secondaryButton } from "./runner-ui";

export type ArcAct = (action: ArcAction, key: string) => Promise<boolean>;

function setState(set: ArcRunnerSet, busy: number): { label: string; color: string } {
  if (set.paused) return { label: busy ? "Paused, finishing current jobs" : "Paused", color: "var(--warn)" };
  return set.listening ? { label: "Listening for jobs", color: "var(--success)" } : { label: "Not connected to GitHub", color: "var(--danger)" };
}

const LIMITS = [
  { field: "min", label: "Keep ready", help: "keepReady" },
  { field: "max", label: "Run at most", help: "runAtMost" },
] as const;

const someRunners = (names: string[]) => names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");

function LabelEditor({ set, runners, outside, pending, act, onClose }: Pick<Props, "set" | "runners" | "outside" | "pending" | "act"> & { onClose: () => void }) {
  const [text, setText] = useState(set.labels.filter((l) => l !== set.name).join(", "));
  const id = `${set.namespace}/${set.name}`;
  // ARC adds the set's name itself.
  const labels = parseLabels(text).filter((l) => l !== set.name);
  const changed = [...labels, set.name].sort().join() !== [...set.labels].sort().join();
  const error = relabelError(set, runners.map((r) => r.state), labels);
  const added = sharedWith(outside, labels.filter((l) => !set.labels.includes(l)));
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (changed && !error) void act({ action: "set-labels", namespace: set.namespace, set: set.name, labels }, `labels:${id}`).then((ok) => ok && onClose());
      }}
      className="space-y-3 rounded-lg border border-(--border) bg-(--bg-inset) p-3 text-xs text-(--text-secondary)"
    >
      <label className="block space-y-1.5 font-medium">
        <span className="block">Labels</span>
        <input autoFocus value={text} onChange={(e) => setText(e.target.value)} aria-describedby={`${id}-labels`} className={`${inputClass} ${mono}`} />
      </label>
      {added.map((s) => (
        <p key={s.label}>
          <span className="font-medium text-(--text-primary)">{s.label} is also on {someRunners(s.runners)}.</span> Once this set is running, GitHub can send
          their jobs here.
        </p>
      ))}
      <HostedLabelWarning labels={hostedLabels(labels)} />
      <p id={`${id}-labels`} className={error ? "text-(--danger)" : undefined}>
        {error ??
          `Separate labels with commas. ${set.name} always works as a label too.${set.paused ? " The set stays paused, so you can check it before jobs arrive." : ""} Change the Helm values file as well, so the two match.`}
      </p>
      <div className="flex gap-2">
        <button type="submit" disabled={!changed || error !== null || pending !== null} className={primaryButton}>
          {pending === `labels:${id}` ? "Saving…" : "Save labels"}
        </button>
        <button type="button" onClick={onClose} className={secondaryButton}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface Props extends ManageProps {
  set: ArcRunnerSet;
  runners: ArcRunner[];
  /** Labels on runners outside the cluster. */
  outside: SharedLabel[];
  /** Runners the nodes can hold in total, or null when unknown. */
  space: number | null;
  act: ArcAct;
}

/** One runner set: what it answers to, how many runners it may use, and pause. */
export function AksRunnerSet({ set, runners, outside, space, act, ...manage }: Props) {
  const { pending } = manage;
  const [draft, setDraft] = useState<{ min: string; max: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [labelling, setLabelling] = useState(false);
  const [resizing, setResizing] = useState(false);
  const id = `${set.namespace}/${set.name}`;
  const inputId = useId();
  const busy = runners.filter((r) => r.state === "busy").length;
  const state = setState(set, busy);
  const shown = draft ?? { min: String(set.min), max: set.max === null ? "" : String(set.max) };
  const min = shown.min.trim() === "" ? NaN : Number(shown.min);
  const max = shown.max.trim() === "" ? NaN : Number(shown.max);
  const error = draft ? limitsError(min, max) : null;
  const changed = draft !== null && (min !== set.min || max !== set.max);
  const target = { namespace: set.namespace, set: set.name };

  return (
    <li className="space-y-4 px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className={`text-sm font-medium text-(--text-primary) ${mono}`}>{set.name}</span>
            <span className="inline-flex items-center gap-1.5 text-xs text-(--text-secondary)">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: state.color }} aria-hidden />
              {state.label}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Labels labels={set.labels} />
            {!labelling && (
              <Explained help="labels" label="labels">
                <button type="button" onClick={() => setLabelling(true)} className={`rounded text-xs text-(--text-muted) underline hover:text-(--accent) ${focusRing}`}>
                  Edit labels
                </button>
              </Explained>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-(--text-muted)">
            <span>
              Each runner: {sizeText(set.settings)}
              {set.settings.pool && `, on ${set.settings.pool}`}
            </span>
            {!resizing && (
              <button type="button" onClick={() => setResizing(true)} className={`rounded underline hover:text-(--accent) ${focusRing}`}>
                Edit runner settings
              </button>
            )}
            <CopyHelmValues set={set} />
          </div>
        </div>
        {set.paused ? (
          <button type="button" disabled={pending !== null} onClick={() => void act({ action: "resume", ...target }, `resume:${id}`)} className={primaryButton}>
            {pending === `resume:${id}` ? "Resuming…" : "Resume"}
          </button>
        ) : (
          !confirming && (
            <Explained help="pauseSet" label={`pausing ${set.name}`}>
              <button type="button" disabled={pending !== null} onClick={() => setConfirming(true)} className={secondaryButton}>
                Pause
              </button>
            </Explained>
          )
        )}
      </div>

      {set.sharedLabels.map((s) => (
        <p key={s.label} className="rounded-lg bg-(--warn-muted) px-3 py-2 text-xs text-(--text-secondary)">
          <span className="font-medium text-(--text-primary)">Shares {s.label} with runners outside this cluster.</span> GitHub can send
          these jobs here or to {someRunners(s.runners)}.
        </p>
      ))}

      {labelling && <LabelEditor set={set} runners={runners} outside={outside} pending={pending} act={act} onClose={() => setLabelling(false)} />}

      {resizing && <AksRunnerSettings {...manage} set={set} onClose={() => setResizing(false)} />}

      {confirming && !set.paused && (
        <div className="space-y-3 rounded-lg border border-(--border) bg-(--bg-inset) p-3 text-xs text-(--text-secondary)">
          <p>Jobs already running finish normally.</p>
          <DowntimeNote
            downtime={{
              kind: "down",
              text: `New jobs for ${set.name} wait in GitHub until you resume${set.sharedLabels.length > 0 ? ", unless another runner with the same labels takes them" : ""}. GitHub cancels a job that has waited 24 hours.`,
            }}
          />
          <div className="flex gap-2">
            <button
              type="button"
              disabled={pending !== null}
              onClick={() => void act({ action: "pause", ...target }, `pause:${id}`).then((ok) => ok && setConfirming(false))}
              className={primaryButton}
            >
              {pending === `pause:${id}` ? "Pausing…" : `Pause ${set.name}`}
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={secondaryButton}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {!set.paused && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (changed && !error) void act({ action: "set-limits", ...target, min, max }, `limits:${id}`).then((ok) => ok && setDraft(null));
          }}
          className="space-y-2"
        >
          <div className="flex flex-wrap items-end gap-3">
            {LIMITS.map(({ field, label, help }) => (
              <div key={field} className="w-32">
                <div className="mb-1.5 flex items-center gap-0.5">
                  <label htmlFor={`${inputId}-${field}`} className="text-xs font-medium text-(--text-secondary)">
                    {label}
                  </label>
                  <InfoTip help={help} label={label} />
                </div>
                <input
                  id={`${inputId}-${field}`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={MAX_LIMIT}
                  value={shown[field]}
                  placeholder={field === "max" ? "No limit" : undefined}
                  onChange={(e) => setDraft({ ...shown, [field]: e.target.value })}
                  aria-describedby={`${id}-hint`}
                  className={`${inputClass} tabular-nums ${mono}`}
                />
              </div>
            ))}
            {changed && (
              <div className="flex gap-2 pb-1">
                <button type="submit" disabled={error !== null || pending !== null} className={primaryButton}>
                  {pending === `limits:${id}` ? "Saving…" : "Save limits"}
                </button>
                <button type="button" onClick={() => setDraft(null)} className={secondaryButton}>
                  Cancel
                </button>
              </div>
            )}
          </div>
          {changed && max === 0 && (
            <div className="text-xs">
              <DowntimeNote downtime={{ kind: "down", text: `No new job starts on ${set.name} until you raise this again.` }} />
            </div>
          )}
          <p id={`${id}-hint`} className={`text-[11px] ${error ? "text-(--danger)" : "text-(--text-muted)"}`}>
            {error ??
              (space !== null && max > space
                ? `These nodes hold ${space} at once. Any more wait for a free space.`
                : changed
                  ? "Change them in the Helm values file too. If the two differ, the next Helm upgrade fails or undoes them."
                  : "Ready runners pick up jobs at once. The rest start when a job arrives.")}
          </p>
        </form>
      )}
    </li>
  );
}
