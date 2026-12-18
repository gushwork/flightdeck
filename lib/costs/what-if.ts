import { projectMonthEnd } from "./rollup";
import type { CloudProvider, CostsSnapshot } from "./types";

/**
 * What-if savings model for `/costs` (client-safe, pure).
 *
 * - A service's monthly run rate is `projectMonthEnd` of its month-to-date spend (straight-line daily pace).
 * - A cut of `pct` applies to the rest of this month. Month-to-date already includes today, so this month's
 *   saving = (projected month-end − month-to-date) × pct. On the last day of the month it is 0.
 * - The saving per month at full run rate = projected month × pct; the saving per year = 12 × that.
 * - Only providers with status "ok" count. Totals are grouped by currency, as the page does, and never summed
 *   across currencies. Spend is before credits; credits are left out, as on the page.
 * - Only services with positive month-to-date spend can be cut.
 */

/** Cut keys are `${provider}:${serviceName}`. */
export const cutKey = (provider: CloudProvider, service: string) => `${provider}:${service}`;

export interface WhatIfRow {
  key: string;
  provider: CloudProvider;
  name: string;
  currency: string;
  monthToDate: number;
  /** Projected full month at the current daily pace. */
  projected: number;
  /** Cut applied, clamped to 0–100. */
  pct: number;
  savingThisMonth: number;
  savingPerMonth: number;
  savingPerYear: number;
}

export interface WhatIfTotal {
  currency: string;
  currentMonthEnd: number;
  newMonthEnd: number;
  savingThisMonth: number;
  savingPerMonth: number;
  savingPerYear: number;
}

export interface WhatIfResult {
  /** Every cuttable service across ok providers, by projected spend, highest first. */
  rows: WhatIfRow[];
  /** One entry per currency, in provider order. */
  totals: WhatIfTotal[];
  /** Days after today left in the month: the days a cut can still change this month. */
  daysLeft: number;
}

const clampPct = (v: number | undefined) => (Number.isFinite(v) ? Math.min(100, Math.max(0, v as number)) : 0);

export function simulateCuts(
  snapshot: Pick<CostsSnapshot, "period" | "providers">,
  cuts: Record<string, number>,
): WhatIfResult {
  const { period } = snapshot;
  const rows: WhatIfRow[] = [];
  const totals = new Map<string, WhatIfTotal>();

  for (const p of snapshot.providers) {
    if (p.status !== "ok") continue;
    const t = totals.get(p.currency) ?? {
      currency: p.currency,
      currentMonthEnd: 0,
      newMonthEnd: 0,
      savingThisMonth: 0,
      savingPerMonth: 0,
      savingPerYear: 0,
    };
    t.currentMonthEnd += projectMonthEnd(p.monthToDate, period);

    for (const s of p.services) {
      if (!(s.monthToDate > 0)) continue;
      const key = cutKey(p.provider, s.name);
      const pct = clampPct(cuts[key]);
      const projected = projectMonthEnd(s.monthToDate, period);
      const share = pct / 100;
      const row: WhatIfRow = {
        key,
        provider: p.provider,
        name: s.name,
        currency: p.currency,
        monthToDate: s.monthToDate,
        projected,
        pct,
        savingThisMonth: (projected - s.monthToDate) * share,
        savingPerMonth: projected * share,
        savingPerYear: projected * share * 12,
      };
      rows.push(row);
      t.savingThisMonth += row.savingThisMonth;
      t.savingPerMonth += row.savingPerMonth;
      t.savingPerYear += row.savingPerYear;
    }
    totals.set(p.currency, t);
  }

  for (const t of totals.values()) t.newMonthEnd = t.currentMonthEnd - t.savingThisMonth;
  rows.sort((a, b) => b.projected - a.projected);
  return { rows, totals: [...totals.values()], daysLeft: period.daysInMonth - period.daysElapsed };
}
