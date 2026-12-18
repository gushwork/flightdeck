import { describe, expect, it } from "vitest";
import type { WorkflowTriggerEvent, WorkflowTriggers } from "./types";
import { describeCron, evaluateTrigger, matchGlob, matchPatternList, nextCronRuns, parseCron, type TriggerInput } from "./trigger-match";

const wf = (...events: WorkflowTriggerEvent[]): WorkflowTriggers => ({ events });
const input = (over: Partial<TriggerInput> = {}): TriggerInput => ({
  event: "push",
  ref: { kind: "branch", name: "main" },
  changedFiles: ["src/index.ts"],
  ...over,
});
const iso = (dates: Date[]) => dates.map((d) => d.toISOString());

describe("matchGlob (GitHub filter pattern cheat sheet)", () => {
  it("* does not cross a slash, ** does", () => {
    expect(matchGlob("feature/*", "feature/my-branch")).toBe(true);
    expect(matchGlob("feature/*", "feature/a/b")).toBe(false);
    expect(matchGlob("feature/**", "feature/a/b")).toBe(true);
    expect(matchGlob("**", "any/thing/at/all")).toBe(true);
    expect(matchGlob("*", "main")).toBe(true);
    expect(matchGlob("*", "releases/v1")).toBe(false);
  });

  it("*.md only matches files at the root; **.js matches at any depth", () => {
    expect(matchGlob("*.md", "README.md")).toBe(true);
    expect(matchGlob("*.md", "docs/a.md")).toBe(false);
    expect(matchGlob("**.js", "index.js")).toBe(true);
    expect(matchGlob("**.js", "src/js/app.js")).toBe(true);
    expect(matchGlob("**.js", "src/app.ts")).toBe(false);
  });

  it("**/ also matches no folder", () => {
    expect(matchGlob("docs/**/*.md", "docs/README.md")).toBe(true);
    expect(matchGlob("docs/**/*.md", "docs/a/b/file.md")).toBe(true);
    expect(matchGlob("**/README.md", "README.md")).toBe(true);
    expect(matchGlob("**/README.md", "js/README.md")).toBe(true);
    expect(matchGlob("**/docs/**", "dir/docs/my-file.txt")).toBe(true);
  });

  it("? and + apply to the previous character, [] is a class or range", () => {
    expect(matchGlob("*.jsx?", "page.js")).toBe(true);
    expect(matchGlob("*.jsx?", "page.jsx")).toBe(true);
    expect(matchGlob("*.jsx?", "page.jsxx")).toBe(false);
    expect(matchGlob("v[12].[0-9]+.[0-9]+", "v1.10.1")).toBe(true);
    expect(matchGlob("v[12].[0-9]+.[0-9]+", "v2.0.0")).toBe(true);
    expect(matchGlob("v[12].[0-9]+.[0-9]+", "v3.0.0")).toBe(false);
    expect(matchGlob("v2*", "v2.9")).toBe(true);
  });

  it("dots are literal and a leading ! negates", () => {
    expect(matchGlob("v1.0", "v1x0")).toBe(false);
    expect(matchGlob("!README.md", "README.md")).toBe(false);
    expect(matchGlob("!README.md", "hello.md")).toBe(true);
  });
});

describe("matchPatternList (order matters, last match wins)", () => {
  it("a later ! removes and a later positive adds back", () => {
    expect(matchPatternList(["*.md", "!README.md"], "hello.md").included).toBe(true);
    expect(matchPatternList(["*.md", "!README.md"], "README.md")).toEqual({ included: false, decidingIndex: 1 });
    expect(matchPatternList(["*.md", "!README.md", "README*"], "README.md")).toEqual({ included: true, decidingIndex: 2 });
    expect(matchPatternList(["*.md", "!README.md"], "docs/hello.md")).toEqual({ included: false, decidingIndex: null });
  });

  it("a list of only negative patterns includes nothing", () => {
    expect(matchPatternList(["!main"], "dev").included).toBe(false);
  });
});

describe("evaluateTrigger", () => {
  it("fails at the event step when the event is not listed", () => {
    const r = evaluateTrigger(wf({ event: "pull_request" }), input());
    expect(r.runs).toBe(false);
    expect(r.steps[0].tone).toBe("danger");
    expect(r.verdict).toContain("does not listen for push");
  });

  it("push with no filters runs for branches and tags", () => {
    const t = wf({ event: "push" });
    expect(evaluateTrigger(t, input()).runs).toBe(true);
    expect(evaluateTrigger(t, input({ ref: { kind: "tag", name: "v1.2.3" } })).runs).toBe(true);
  });

  it("push with only tag filters skips branch pushes", () => {
    const t = wf({ event: "push", tags: ["v*"] });
    const branch = evaluateTrigger(t, input());
    expect(branch.runs).toBe(false);
    expect(branch.verdict).toContain("Only tag filters");
    const tag = evaluateTrigger(t, input({ ref: { kind: "tag", name: "v1.2.3" } }));
    expect(tag.runs).toBe(true);
    expect(tag.considered.find((c) => c.pattern === "v*")?.deciding).toBe(true);
  });

  it("push with only branch filters skips tag pushes", () => {
    const t = wf({ event: "push", branches: ["main"] });
    expect(evaluateTrigger(t, input()).runs).toBe(true);
    const tag = evaluateTrigger(t, input({ ref: { kind: "tag", name: "v1.2.3" } }));
    expect(tag.runs).toBe(false);
    expect(tag.verdict).toContain("Only branch filters");
  });

  it("does not check path filters for tag pushes", () => {
    const t = wf({ event: "push", tags: ["v*"], paths: ["src/**"] });
    const r = evaluateTrigger(t, input({ ref: { kind: "tag", name: "v1.2.3" }, changedFiles: ["README.md"] }));
    expect(r.runs).toBe(true);
    expect(r.considered.find((c) => c.filter === "paths")?.evaluated).toBe(false);
  });

  it("branches-ignore skips a matching branch", () => {
    const t = wf({ event: "push", branchesIgnore: ["dependabot/**"] });
    expect(evaluateTrigger(t, input({ ref: { kind: "branch", name: "dependabot/npm/x" } })).runs).toBe(false);
    expect(evaluateTrigger(t, input()).runs).toBe(true);
  });

  it("paths-ignore skips only when every changed file is ignored", () => {
    const t = wf({ event: "push", pathsIgnore: ["docs/**", "**.md"] });
    const allIgnored = evaluateTrigger(t, input({ changedFiles: ["README.md", "docs/intro.md"] }));
    expect(allIgnored.runs).toBe(false);
    expect(allIgnored.steps[2].value).toBe("all 2 files ignored");
    const mixed = evaluateTrigger(t, input({ changedFiles: ["README.md", "src/app.ts"] }));
    expect(mixed.runs).toBe(true);
    expect(mixed.verdict).toContain('"src/app.ts" is not ignored');
  });

  it("paths runs when at least one file matches after negations", () => {
    const t = wf({ event: "push", paths: ["src/**", "!src/**/*.test.ts"] });
    expect(evaluateTrigger(t, input({ changedFiles: ["src/a.test.ts"] })).runs).toBe(false);
    const r = evaluateTrigger(t, input({ changedFiles: ["src/a.test.ts", "src/a.ts"] }));
    expect(r.runs).toBe(true);
    expect(r.considered.filter((c) => c.deciding).map((c) => c.pattern)).toEqual(["src/**"]);
  });

  it("needs both the branch and the path filter to pass", () => {
    const t = wf({ event: "push", branches: ["main"], paths: ["src/**"] });
    expect(evaluateTrigger(t, input({ changedFiles: ["docs/a.md"] })).runs).toBe(false);
    expect(evaluateTrigger(t, input({ ref: { kind: "branch", name: "dev" } })).runs).toBe(false);
    expect(evaluateTrigger(t, input()).runs).toBe(true);
  });

  it("pull_request branch filters match the base branch", () => {
    const t = wf({ event: "pull_request", branches: ["main"] });
    const r = evaluateTrigger(t, input({ event: "pull_request" }));
    expect(r.runs).toBe(true);
    expect(r.steps[1].label).toBe("Base branch filter");
    expect(r.verdict).toContain("base branch");
    expect(evaluateTrigger(t, input({ event: "pull_request", ref: { kind: "branch", name: "feature/x" } })).runs).toBe(false);
  });

  it("pull_request defaults to opened, synchronize and reopened", () => {
    const t = wf({ event: "pull_request" });
    expect(evaluateTrigger(t, input({ event: "pull_request", activityType: "synchronize" })).runs).toBe(true);
    expect(evaluateTrigger(t, input({ event: "pull_request", activityType: "closed" })).runs).toBe(false);
    const typed = wf({ event: "pull_request", types: ["closed"] });
    expect(evaluateTrigger(typed, input({ event: "pull_request", activityType: "closed" })).runs).toBe(true);
  });

  it("reports branches plus branches-ignore as a config error", () => {
    const r = evaluateTrigger(wf({ event: "push", branches: ["main"], branchesIgnore: ["dev"] }), input());
    expect(r.runs).toBe(false);
    expect(r.steps[1].tone).toBe("danger");
    expect(r.verdict).toContain("can't be combined");
    const p = evaluateTrigger(wf({ event: "push", paths: ["a"], pathsIgnore: ["b"] }), input());
    expect(p.steps[2].value).toBe("config error");
  });

  it("explains events that are not push or pull request", () => {
    const t = wf({ event: "workflow_dispatch" }, { event: "schedule", crons: ["0 3 * * *"] }, { event: "workflow_call" });
    expect(evaluateTrigger(t, input({ event: "workflow_dispatch" })).verdict).toContain("by hand");
    const s = evaluateTrigger(t, input({ event: "schedule" }));
    expect(s.verdict).toContain("default branch");
    expect(s.verdict).toContain("Every day at 03:00 UTC");
    expect(evaluateTrigger(t, input({ event: "workflow_call" })).verdict).toContain("another workflow");
  });
});

describe("cron", () => {
  const from = new Date("2026-11-27T10:07:30Z"); // a Friday

  it("describes common schedules", () => {
    expect(describeCron("0 3 * * *")).toBe("Every day at 03:00 UTC");
    expect(describeCron("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCron("*/15 9-17 * * 1-5")).toBe("Every 15 minutes, from 09:00 to 17:59 UTC, Monday to Friday");
    expect(describeCron("0 * * * *")).toBe("Every hour, on the hour");
    expect(describeCron("0 0 * * SUN")).toBe("At 00:00 UTC, on Sunday");
    expect(describeCron("0 12 1,15 * 1")).toBe("At 12:00 UTC, on day 1 and 15 of the month, or on Monday");
    expect(describeCron("0 0 1 JAN *")).toBe("At 00:00 UTC, on day 1 of the month in January");
    expect(describeCron("nope")).toBe("Not a valid cron expression");
  });

  it("rejects invalid expressions", () => {
    for (const bad of ["", "* * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "5-1 * * * *", "*/0 * * * *", "* * * * FOO"]) {
      expect(parseCron(bad)).toBeNull();
      expect(nextCronRuns(bad, from, 5)).toEqual([]);
    }
  });

  it("finds the next daily runs strictly after from", () => {
    expect(iso(nextCronRuns("0 3 * * *", from, 2))).toEqual(["2026-11-28T03:00:00.000Z", "2026-11-29T03:00:00.000Z"]);
    expect(iso(nextCronRuns("7 10 * * *", new Date("2026-11-27T10:07:00Z"), 1))).toEqual(["2026-11-28T10:07:00.000Z"]);
  });

  it("handles steps, ranges and weekdays", () => {
    expect(iso(nextCronRuns("*/15 9-17 * * 1-5", from, 5))).toEqual([
      "2026-11-27T10:15:00.000Z",
      "2026-11-27T10:30:00.000Z",
      "2026-11-27T10:45:00.000Z",
      "2026-11-27T11:00:00.000Z",
      "2026-11-27T11:15:00.000Z",
    ]);
    // After 17:45 on Friday, the next run is Monday 09:00.
    expect(iso(nextCronRuns("*/15 9-17 * * 1-5", new Date("2026-11-27T17:50:00Z"), 1))).toEqual(["2026-11-30T09:00:00.000Z"]);
  });

  it("ORs day-of-month and day-of-week when both are set", () => {
    // Day 1 of the month, or any Monday.
    expect(iso(nextCronRuns("0 0 1 * MON", from, 3))).toEqual([
      "2026-11-30T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
      "2026-12-07T00:00:00.000Z",
    ]);
  });

  it("supports names, lists and Sunday as 7", () => {
    expect(iso(nextCronRuns("30 6 * JAN,FEB 7", from, 1))).toEqual(["2027-01-03T06:30:00.000Z"]);
    expect(iso(nextCronRuns("0 0 29 2 *", from, 1))).toEqual(["2028-02-29T00:00:00.000Z"]);
  });
});
