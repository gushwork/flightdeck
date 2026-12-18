"use client";

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { PROVIDER_LABEL, type CostsSnapshot } from "@/lib/costs/types";
import { simulateCuts, type WhatIfResult, type WhatIfRow, type WhatIfTotal } from "@/lib/costs/what-if";
import { cn } from "@/lib/utils";

const PREVIEW = 8;
const QUICK = [
  { pct: 0, label: "0%" },
  { pct: 25, label: "25%" },
  { pct: 50, label: "50%" },
  { pct: 100, label: "Off" },
];
const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--accent)/20";
const mono = "font-(family-name:--font-mono) tabular-nums";
const button =
  "rounded-lg border border-(--border) bg-(--bg-surface) px-3 py-1.5 text-xs font-medium text-(--text-secondary) transition-colors hover:border-(--accent)/50 hover:text-(--accent)";

function money(n: number, currency: string, whole = Math.abs(n) >= 1000): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(n);
}

/** Rounded for prose: 3 significant figures from 1,000, whole units from 1, cents below. */
function about(n: number, currency: string): string {
  if (n >= 1000) {
    const step = 10 ** (Math.floor(Math.log10(n)) - 2);
    return money(Math.round(n / step) * step, currency, true);
  }
  return n >= 1 ? money(Math.round(n), currency, true) : money(n, currency, false);
}

/** "a", "a and b", "a, b and c". */
function joinList(items: string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const pctLabel = (pct: number) => (pct === 100 ? "Off" : `${pct}%`);
const valueText = (pct: number) => (pct === 0 ? "No cut" : pct === 100 ? "Off, cut 100%" : `Cut ${pct}%`);

const MOTION_QUERY = "(prefers-reduced-motion: reduce)";
function subscribeMotion(onChange: () => void) {
  const q = window.matchMedia(MOTION_QUERY);
  q.addEventListener("change", onChange);
  return () => q.removeEventListener("change", onChange);
}
function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeMotion, () => window.matchMedia(MOTION_QUERY).matches, () => false);
}

/** Eases from the number on screen to `target`; jumps straight there under reduced motion. */
function useTween(target: number, ms = 450): number {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const start = from.current;
    const duration = reduced ? 0 : ms;
    const t0 = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = duration > 0 ? Math.min(1, (now - t0) / duration) : 1;
      const v = t >= 1 ? target : start + (target - start) * (1 - (1 - t) ** 3);
      from.current = v;
      setShown(v);
      if (t < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, ms, reduced]);
  return reduced ? target : shown;
}

function AnimatedMoney({ value, currency }: { value: number; currency: string }) {
  const shown = useTween(value);
  return <>{money(shown, currency, Math.abs(value) >= 1000)}</>;
}

function verdict(result: WhatIfResult): { text: string; saving: boolean } {
  const active = result.rows.filter((r) => r.pct > 0).sort((a, b) => b.savingPerMonth - a.savingPerMonth);
  const saved = result.totals.filter((t) => t.savingPerMonth > 0);
  if (active.length === 0 || saved.length === 0) {
    return { text: "No cuts yet. Drag a slider, or pick Off to turn a service off.", saving: false };
  }
  const phrases = active.map((r) => (r.pct === 100 ? `turning off ${r.name}` : `cutting ${r.name} by ${r.pct}%`));
  const named = phrases.length > 3 ? [...phrases.slice(0, 2), `${phrases.length - 2} more cuts`] : phrases;
  const subject = joinList(named);
  const perMonth = joinList(saved.map((t) => about(t.savingPerMonth, t.currency)));
  const perYear = joinList(saved.map((t) => about(t.savingPerYear, t.currency)));
  return {
    text: `${subject[0].toUpperCase()}${subject.slice(1)} saves about ${perMonth} a month — ${perYear} a year.`,
    saving: true,
  };
}

function Stat({ label, value, currency, good, sub }: {
  label: string;
  value: number;
  currency: string;
  good?: boolean;
  sub: ReactNode;
}) {
  return (
    <div className="px-5 py-4">
      <p className="text-xs font-medium text-(--text-secondary)">{label}</p>
      <p className={cn("mt-1 text-3xl font-light", mono, good ? "text-(--success)" : "text-(--text-primary)")}>
        <AnimatedMoney value={value} currency={currency} />
      </p>
      <p className="mt-1 text-[11px] text-(--text-faint)">{sub}</p>
    </div>
  );
}

function Summary({ total, daysLeft, showCurrency }: { total: WhatIfTotal; daysLeft: number; showCurrency: boolean }) {
  const { currency } = total;
  const cutting = total.savingPerMonth > 0.005;
  const tag = showCurrency ? ` · ${currency}` : "";
  const monthSub =
    total.savingThisMonth > 0.005 ? (
      <>
        was <s className={mono}>{money(total.currentMonthEnd, currency)}</s> · {daysLeft} day{daysLeft === 1 ? "" : "s"}{" "}
        left this month
      </>
    ) : cutting ? (
      "Today is the last day of the month, so the saving starts next month"
    ) : (
      "At the current daily pace"
    );
  return (
    <div className="grid divide-y divide-(--border-hairline) rounded-xl border border-(--border-hairline) sm:grid-cols-3 sm:divide-x sm:divide-y-0">
      <Stat label={`New month-end projection${tag}`} value={total.newMonthEnd} currency={currency} sub={monthSub} />
      <Stat
        label={`Saved per month${tag}`}
        value={total.savingPerMonth}
        currency={currency}
        good={cutting}
        sub="At the full monthly run rate"
      />
      <Stat
        label={`Saved per year${tag}`}
        value={total.savingPerYear}
        currency={currency}
        good={cutting}
        sub="12 × the monthly saving"
      />
    </div>
  );
}

function CutRow({ row, max, onCut }: { row: WhatIfRow; max: number; onCut: (pct: number) => void }) {
  const cloud = PROVIDER_LABEL[row.provider];
  const width = (part: number) => `${max > 0 ? Math.max(0, (part / max) * 100) : 0}%`;
  const cut = row.projected * (row.pct / 100);
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,13rem)_auto_6.5rem]">
      <div className="order-1 min-w-0 sm:order-none">
        <p className="truncate text-[13px] font-medium text-(--text-primary)" title={row.name}>
          {row.name}
        </p>
        <p className="mt-0.5 text-[11px] text-(--text-muted)">
          {cloud} ·{" "}
          <span className={cn(mono, row.pct === 100 && "line-through")}>{money(row.projected, row.currency)}</span>
          /mo projected
        </p>
        <div className="mt-1.5 flex h-1 w-full max-w-48 overflow-hidden rounded-full bg-(--bg-muted)" aria-hidden>
          <div
            className="h-full bg-(--accent) transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: width(row.projected - cut) }}
          />
          <div
            className="h-full bg-(--success)/40 transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: width(cut) }}
          />
        </div>
      </div>

      <div className="order-3 col-span-2 flex items-center gap-2 sm:order-none sm:col-span-1">
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={row.pct}
          onChange={(e) => onCut(Number(e.target.value))}
          aria-label={`Cut ${row.name} (${cloud})`}
          aria-valuetext={valueText(row.pct)}
          className={cn("h-4 w-full min-w-0 cursor-pointer rounded-lg accent-(--accent)", focusRing)}
        />
        <span className={cn("w-8 shrink-0 text-right text-[11px] text-(--text-secondary)", mono)} aria-hidden>
          {pctLabel(row.pct)}
        </span>
      </div>

      <div
        role="group"
        aria-label={`Quick cuts for ${row.name}`}
        className="order-4 col-span-2 flex gap-1 sm:order-none sm:col-span-1"
      >
        {QUICK.map((q) => {
          const on = row.pct === q.pct;
          return (
            <button
              key={q.pct}
              type="button"
              aria-pressed={on}
              onClick={() => onCut(q.pct)}
              className={cn(
                "rounded-lg border px-2 py-0.5 text-[11px] font-medium transition-colors",
                on
                  ? "border-(--accent)/40 bg-(--accent-muted) text-(--accent)"
                  : "border-(--border) bg-(--bg-surface) text-(--text-secondary) hover:border-(--accent)/50 hover:text-(--accent)",
                focusRing,
              )}
            >
              {q.label}
            </button>
          );
        })}
      </div>

      <p className={cn("order-2 text-right text-xs sm:order-none", mono)}>
        {row.savingPerMonth > 0 ? (
          <>
            <span aria-hidden className="text-(--success)">
              −{money(row.savingPerMonth, row.currency)}/mo
            </span>
            <span className="sr-only">
              Saves {money(row.savingPerMonth, row.currency)} a month
            </span>
          </>
        ) : (
          <span className="text-(--text-faint)">
            <span aria-hidden>—</span>
            <span className="sr-only">No saving</span>
          </span>
        )}
      </p>
    </li>
  );
}

/** Interactive "what if we cut these services?" card for `/costs`. State lives in React only. */
export function WhatIf({ snapshot }: { snapshot: CostsSnapshot }) {
  const [cuts, setCuts] = useState<Record<string, number>>({});
  const [showAll, setShowAll] = useState(false);
  const listId = useId();
  const result = useMemo(() => simulateCuts(snapshot, cuts), [snapshot, cuts]);

  if (result.rows.length === 0) return null;

  const rows = result.rows;
  const visible = showAll ? rows : rows.slice(0, PREVIEW);
  const hiddenCuts = showAll ? 0 : rows.slice(PREVIEW).filter((r) => r.pct > 0).length;
  const { text, saving } = verdict(result);

  const setCut = (key: string, pct: number) =>
    setCuts((c) => {
      const next = { ...c };
      if (pct > 0) next[key] = pct;
      else delete next[key];
      return next;
    });

  return (
    <section aria-labelledby="costs-whatif-heading">
      <div className="mb-3 flex items-end justify-between gap-3">
        <div>
          <h2 id="costs-whatif-heading" className="text-sm font-semibold text-(--text-primary)">
            What if you cut back?
          </h2>
          <p className="mt-0.5 text-xs text-(--text-muted)">
            Drag a slider or pick a quick cut. This is a simulation. Nothing changes in your clouds.
          </p>
        </div>
        <button type="button" onClick={() => setCuts({})} className={cn(button, "shrink-0", focusRing)}>
          Reset
        </button>
      </div>

      <div className="rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
        <div className="space-y-3 p-4">
          {result.totals.map((t) => (
            <Summary key={t.currency} total={t} daysLeft={result.daysLeft} showCurrency={result.totals.length > 1} />
          ))}
          <p
            aria-live="polite"
            className={cn(
              "rounded-lg border px-3 py-2 text-xs font-medium",
              saving
                ? "border-(--success)/20 bg-(--success-muted) text-(--success)"
                : "border-(--border) bg-(--bg-muted) text-(--text-secondary)",
            )}
          >
            {text}
          </p>
          <p className="text-[11px] text-(--text-faint)">
            Estimates from this month&apos;s run rate. Real savings depend on commitments, tiers and credits.
          </p>
        </div>

        <ul id={listId} className="divide-y divide-(--border-hairline) border-t border-(--border-hairline)">
          {visible.map((r) => (
            <CutRow key={r.key} row={r} max={rows[0].projected} onCut={(pct) => setCut(r.key, pct)} />
          ))}
        </ul>

        {rows.length > PREVIEW && (
          <div className="border-t border-(--border-hairline) px-4 py-3">
            <button
              type="button"
              aria-expanded={showAll}
              aria-controls={listId}
              onClick={() => setShowAll((v) => !v)}
              className={cn(button, focusRing)}
            >
              {showAll
                ? `Show top ${PREVIEW} services`
                : `Show all ${rows.length} services${hiddenCuts ? ` (${hiddenCuts} cut${hiddenCuts === 1 ? "" : "s"} hidden)` : ""}`}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
