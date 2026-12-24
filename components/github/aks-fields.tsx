"use client";

/** Form pieces shared by the AKS node, pool, cluster and runner settings. */
import { useEffect, useId, useState } from "react";
import { downtimeOf } from "@/lib/arc/downtime";
import type { HelpId } from "@/lib/arc/help";
import { blockedReason, inputError } from "@/lib/arc/manage-plan";
import type { ArcSnapshot, ManageAction, VmPrice } from "@/lib/arc/types";
import { cn } from "@/lib/utils";
import { AKS_API, call } from "./aks-api";
import { DowntimeNote, InfoTip } from "./aks-info";
import { dangerSolid, focusRing, inputClass, mono, primaryButton, secondaryButton } from "./runner-ui";

/** Resolves to why it failed, or null when it worked. */
export type Manage = (action: ManageAction, key: string) => Promise<string | null>;

export interface ManageProps {
  snapshot: ArcSnapshot;
  /** Key of the change being made now; only one at a time. */
  pending: string | null;
  manage: Manage;
}

/** An empty field is not zero. */
export const toNumber = (text: string) => (text.trim() === "" ? NaN : Number(text));

/** "a=1, b=2" → entries; a name without a value is kept, so the check can point at it. */
export const toList = (text: string) => text.split(/[,\n]+/).map((x) => x.trim()).filter(Boolean);
export const toLabels = (text: string) => Object.fromEntries(toList(text).map((x) => [x.split("=")[0], x.split("=").slice(1).join("=")]));

interface FieldProps {
  label: string;
  /** What its info icon explains. */
  help?: HelpId;
  hint?: string;
  className?: string;
}

function Field({ label, help, hint, className, children }: FieldProps & { children: (ids: { id: string; describedBy?: string }) => React.ReactNode }) {
  const id = useId();
  return (
    <div className={cn("max-w-full", className ?? "w-40")}>
      <div className="mb-1.5 flex items-center gap-0.5">
        <label htmlFor={id} className="text-xs font-medium text-(--text-secondary)">
          {label}
        </label>
        {help && <InfoTip help={help} label={label} />}
      </div>
      {children({ id, describedBy: hint ? `${id}-hint` : undefined })}
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-[11px] text-(--text-muted)">
          {hint}
        </p>
      )}
    </div>
  );
}

interface TextFieldProps extends FieldProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: "text" | "number" | "time";
  step?: number;
  list?: string;
}

export function TextField({ value, onChange, placeholder, type = "text", step, list, ...field }: TextFieldProps) {
  return (
    <Field {...field}>
      {({ id, describedBy }) => (
        <input
          id={id}
          type={type}
          inputMode={type === "number" ? "decimal" : undefined}
          min={type === "number" ? 0 : undefined}
          step={step ?? (type === "number" ? 1 : undefined)}
          list={list}
          value={value}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          aria-describedby={describedBy}
          onChange={(e) => onChange(e.target.value)}
          className={`${inputClass} tabular-nums ${mono}`}
        />
      )}
    </Field>
  );
}

export function SelectField({ value, onChange, options, ...field }: FieldProps & { value: string; onChange: (value: string) => void; options: { value: string; label: string }[] }) {
  return (
    <Field {...field}>
      {({ id, describedBy }) => (
        <select id={id} value={value} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} className={inputClass}>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

export function CheckField({ checked, onChange, label, help, hint }: { checked: boolean; onChange: (checked: boolean) => void; label: string; help: HelpId; hint: string }) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(e.target.checked)}
        className={`mt-0.5 h-4 w-4 shrink-0 accent-(--accent) ${focusRing}`}
      />
      <div className="min-w-0 text-xs wrap-anywhere">
        <div className="flex items-center gap-0.5">
          <label htmlFor={id} className="font-medium text-(--text-primary)">
            {label}
          </label>
          <InfoTip help={help} label={label} />
        </div>
        <p id={`${id}-hint`} className="text-(--text-muted)">
          {hint}
        </p>
      </div>
    </div>
  );
}

interface ActionFormProps extends ManageProps {
  action: ManageAction;
  /** What the change is made to; tells two open forms apart. */
  target?: string;
  /** Says exactly what the button does. */
  label: string;
  busyLabel: string;
  danger?: boolean;
  /** false = nothing to save yet. */
  changed?: boolean;
  onClose: () => void;
  children?: React.ReactNode;
  /** More buttons next to Cancel. */
  extra?: React.ReactNode;
}

/** One change: what it does, what it interrupts, why it cannot be made now if so, and the button that makes it. */
export function ActionForm({ snapshot, pending, manage, action, target = "", label, busyLabel, danger, changed = true, onClose, children, extra }: ActionFormProps) {
  const [failure, setFailure] = useState<string | null>(null);
  const key = `${action.action}:${target}`;
  const invalid = changed ? inputError(action) : null;
  const blocked = changed && !invalid ? blockedReason(snapshot, action) : null;
  const downtime = changed && !invalid ? downtimeOf(snapshot, action) : [];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!changed || invalid || blocked || pending !== null) return;
        setFailure(null);
        void manage(action, key).then((error) => (error ? setFailure(error) : onClose()));
      }}
      className="space-y-3 rounded-lg border border-(--border) bg-(--bg-inset) p-4 text-xs text-(--text-secondary) wrap-anywhere"
    >
      {children}
      <div aria-live="polite" className="space-y-3 empty:hidden">
        {downtime.map((d) => (
          <DowntimeNote key={d.kind} downtime={d} />
        ))}
        {invalid && <p className="text-(--danger)">{invalid}</p>}
        {blocked && <p className="rounded-lg bg-(--warn-muted) px-3 py-2 text-(--text-primary)">{blocked}</p>}
        {failure && !invalid && !blocked && <p className="text-(--danger)">{failure}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={!changed || invalid !== null || blocked !== null || pending !== null} className={danger ? dangerSolid : primaryButton}>
          {pending === key ? busyLabel : label}
        </button>
        <button type="button" onClick={onClose} className={secondaryButton}>
          Cancel
        </button>
        {extra}
      </div>
    </form>
  );
}

const HOURS_A_MONTH = 730;

/** "$166" for one node a month; nothing when the price is unknown. */
export const monthly = (hourly: number | null | undefined, count = 1) => (hourly == null ? null : `$${Math.round(hourly * HOURS_A_MONTH * count).toLocaleString("en-US")}`);

/** Azure's list prices by VM size. Sizes without a price are simply missing. */
export function useVmPrices(sizes: string[], region: string): Record<string, VmPrice> {
  const [prices, setPrices] = useState<Record<string, VmPrice>>({});
  const wanted = [...new Set(sizes)].filter(Boolean).sort().join();
  useEffect(() => {
    let cancelled = false;
    // Waits for a pause in typing, because the size can come from a text field.
    const timer = setTimeout(() => {
      for (const size of wanted ? wanted.split(",") : []) {
        call<VmPrice>(`${AKS_API}/price?size=${encodeURIComponent(size)}&region=${encodeURIComponent(region)}`).then(
          (p) => !cancelled && setPrices((now) => ({ ...now, [size]: p })),
          () => undefined, // A price is a help, not a need.
        );
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [wanted, region]);
  return prices;
}
