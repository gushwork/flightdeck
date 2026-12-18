import { describe, expect, it } from "vitest";
import { costPeriod } from "./rollup";
import type { CostPeriod, CostsSnapshot, ProviderCost, ServiceCost } from "./types";
import { simulateCuts } from "./what-if";

// November 2026 has 30 days. On day 10, $100 month to date projects to $300.
const DAY_10 = costPeriod(new Date("2026-11-10T12:00:00Z"));

function ok(
  provider: "aws" | "azure" | "gcp",
  services: ServiceCost[],
  extra: Partial<Extract<ProviderCost, { status: "ok" }>> = {},
): ProviderCost {
  return {
    provider,
    status: "ok",
    scope: "1 account",
    currency: "USD",
    monthToDate: services.reduce((n, s) => n + s.monthToDate, 0),
    lastMonth: 0,
    services,
    credits: { monthToDate: 0, lastMonth: 0 },
    ...extra,
  };
}

const svc = (name: string, monthToDate: number): ServiceCost => ({ name, monthToDate, lastMonth: 0 });

function snap(providers: ProviderCost[], period: CostPeriod = DAY_10): CostsSnapshot {
  return { period, providers, fetchedAt: "2026-11-10T12:00:00Z" };
}

const AWS = ok("aws", [svc("EC2", 100), svc("S3", 20)]);
const GCP = ok("gcp", [svc("Compute Engine", 50)]);

describe("simulateCuts", () => {
  it("saves nothing without cuts", () => {
    const r = simulateCuts(snap([AWS, GCP]), {});
    expect(r.totals).toHaveLength(1);
    const t = r.totals[0];
    expect(t.currentMonthEnd).toBeCloseTo(510);
    expect(t.newMonthEnd).toBeCloseTo(510);
    expect(t.savingThisMonth).toBe(0);
    expect(t.savingPerMonth).toBe(0);
    expect(t.savingPerYear).toBe(0);
    expect(r.rows.map((x) => x.key)).toEqual(["aws:EC2", "gcp:Compute Engine", "aws:S3"]);
    expect(r.daysLeft).toBe(20);
  });

  it("turns a service off with a 100% cut", () => {
    const r = simulateCuts(snap([AWS]), { "aws:S3": 100 });
    const s3 = r.rows.find((x) => x.key === "aws:S3")!;
    expect(s3.projected).toBeCloseTo(60);
    expect(s3.savingThisMonth).toBeCloseTo(40); // the 20 remaining days
    expect(s3.savingPerMonth).toBeCloseTo(60);
    expect(s3.savingPerYear).toBeCloseTo(720);
    expect(r.totals[0].newMonthEnd).toBeCloseTo(360 - 40);
  });

  it("halves a service with a 50% cut", () => {
    const r = simulateCuts(snap([AWS]), { "aws:EC2": 50 });
    const t = r.totals[0];
    expect(t.savingThisMonth).toBeCloseTo(100);
    expect(t.savingPerMonth).toBeCloseTo(150);
    expect(t.savingPerYear).toBeCloseTo(1800);
    expect(t.newMonthEnd).toBeCloseTo(260);
  });

  it("adds up cuts on two providers in the same currency", () => {
    const r = simulateCuts(snap([AWS, GCP]), { "aws:EC2": 50, "gcp:Compute Engine": 100 });
    const t = r.totals[0];
    expect(t.savingThisMonth).toBeCloseTo(100 + 100);
    expect(t.savingPerMonth).toBeCloseTo(150 + 150);
    expect(t.savingPerYear).toBeCloseTo(3600);
    expect(t.newMonthEnd).toBeCloseTo(510 - 200);
  });

  it("ignores cuts on unknown keys and on providers that are not ok", () => {
    const broken: ProviderCost = { provider: "azure", status: "error", error: "az failed" };
    const r = simulateCuts(snap([AWS, broken]), { "aws:Nope": 50, "azure:EC2": 100, "gcp:EC2": 100, EC2: 100 });
    expect(r.totals).toHaveLength(1);
    expect(r.totals[0].savingPerMonth).toBe(0);
    expect(r.rows.every((x) => x.pct === 0)).toBe(true);
  });

  it("clamps pct to 0–100 and treats non-numbers as 0", () => {
    const over = simulateCuts(snap([AWS]), { "aws:EC2": 150 });
    expect(over.rows[0].pct).toBe(100);
    expect(over.totals[0].savingPerMonth).toBeCloseTo(300);

    const under = simulateCuts(snap([AWS]), { "aws:EC2": -20, "aws:S3": Number.NaN });
    expect(under.rows.map((x) => x.pct)).toEqual([0, 0]);
    expect(under.totals[0].savingPerMonth).toBe(0);
  });

  it("on day 1 nearly the whole month can still be saved", () => {
    const period = costPeriod(new Date("2026-11-01T08:00:00Z"));
    const r = simulateCuts(snap([ok("aws", [svc("EC2", 10)])], period), { "aws:EC2": 50 });
    const t = r.totals[0];
    expect(r.daysLeft).toBe(29);
    expect(t.currentMonthEnd).toBeCloseTo(300);
    expect(t.savingThisMonth).toBeCloseTo(145);
    expect(t.savingPerMonth).toBeCloseTo(150);
    expect(t.newMonthEnd).toBeCloseTo(155);
  });

  it("on the last day nothing changes this month, but the run-rate saving stays", () => {
    const period = costPeriod(new Date("2026-11-30T20:00:00Z"));
    const r = simulateCuts(snap([ok("aws", [svc("EC2", 300)])], period), { "aws:EC2": 50 });
    const t = r.totals[0];
    expect(r.daysLeft).toBe(0);
    expect(t.savingThisMonth).toBe(0);
    expect(t.newMonthEnd).toBeCloseTo(t.currentMonthEnd);
    expect(t.savingPerMonth).toBeCloseTo(150);
    expect(t.savingPerYear).toBeCloseTo(1800);
  });

  it("keeps currencies apart", () => {
    const azure = ok("azure", [svc("Virtual Machines", 40)], { currency: "EUR" });
    const r = simulateCuts(snap([AWS, azure]), { "aws:EC2": 100, "azure:Virtual Machines": 50 });
    expect(r.totals.map((t) => t.currency)).toEqual(["USD", "EUR"]);
    const [usd, eur] = r.totals;
    expect(usd.currentMonthEnd).toBeCloseTo(360);
    expect(usd.savingPerMonth).toBeCloseTo(300);
    expect(eur.currentMonthEnd).toBeCloseTo(120);
    expect(eur.savingPerMonth).toBeCloseTo(60);
    expect(r.rows.find((x) => x.provider === "azure")!.currency).toBe("EUR");
  });

  it("leaves credits out and skips services with no positive spend", () => {
    const withCredits = ok("aws", [svc("EC2", 100), svc("Refunds", -5), svc("Idle", 0)], {
      monthToDate: 100,
      credits: { monthToDate: -30, lastMonth: 0 },
    });
    const r = simulateCuts(snap([withCredits]), { "aws:Refunds": 100, "aws:Idle": 100 });
    expect(r.rows.map((x) => x.name)).toEqual(["EC2"]);
    expect(r.totals[0].currentMonthEnd).toBeCloseTo(300);
    expect(r.totals[0].savingPerMonth).toBe(0);
  });
});
