/**
 * Client-safe, pure helpers for the workflow Trigger tester:
 * GitHub filter-pattern globs, "would this event start a run?", and cron previews (UTC).
 */
import type { WorkflowTriggerEvent, WorkflowTriggers } from "./types";

export type TriggerTone = "success" | "accent" | "warn" | "danger" | "muted";
export type RefKind = "branch" | "tag";
export type FilterKey = "branches" | "branches-ignore" | "tags" | "tags-ignore" | "paths" | "paths-ignore";

export interface TriggerInput {
  event: string;
  ref: { kind: RefKind; name: string };
  changedFiles: string[];
  /** e.g. `opened` for pull_request. Pull request events assume `opened` when this is missing. */
  activityType?: string;
}

export interface TriggerStep {
  id: "event" | "ref" | "paths" | "outcome";
  label: string;
  value: string;
  tone: TriggerTone;
}

export interface ConsideredPattern {
  filter: FilterKey;
  pattern: string;
  /** The ref name or changed files this pattern matches (a leading `!` is ignored here). */
  matches: string[];
  /** False when GitHub does not check this filter for the chosen input. */
  evaluated: boolean;
  /** This pattern decided the result of its filter. */
  deciding: boolean;
}

export interface TriggerResult {
  runs: boolean;
  steps: TriggerStep[];
  verdict: string;
  considered: ConsideredPattern[];
}

// ─── Filter patterns ──────────────────────────────────────────────────────────

const PATTERN_CACHE = new Map<string, RegExp>();

/**
 * GitHub filter pattern → RegExp. `*` = anything but `/`, `**` = anything (`**` then `/` may also
 * match no folder, so `docs/**` + `/*.md` matches docs/a.md), `?` / `+` = zero-or-one / one-or-more
 * of the previous character, `[a-z0-9]` = one character.
 */
function patternRegExp(pattern: string): RegExp {
  const cached = PATTERN_CACHE.get(pattern);
  if (cached) return cached;
  let re = "";
  let canRepeat = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
      canRepeat = false;
    } else if ((c === "?" || c === "+") && canRepeat) {
      re += c;
      canRepeat = false;
    } else if (c === "[" && pattern.indexOf("]", i + 2) > i) {
      const end = pattern.indexOf("]", i + 2);
      re += `[${pattern.slice(i + 1, end).replace(/[\\^]/g, "\\$&")}]`;
      i = end;
      canRepeat = true;
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      canRepeat = true;
    }
  }
  const out = new RegExp(`^${re}$`);
  PATTERN_CACHE.set(pattern, out);
  return out;
}

function bodyMatches(pattern: string, value: string): boolean {
  return patternRegExp(pattern.startsWith("!") ? pattern.slice(1) : pattern).test(value);
}

/** One GitHub filter pattern against one value. A leading `!` inverts the result. */
export function matchGlob(pattern: string, value: string): boolean {
  const hit = bodyMatches(pattern, value);
  return pattern.startsWith("!") ? !hit : hit;
}

/**
 * A filter list in order: the last pattern that matches decides. A matching `!pattern`
 * removes the value; a later positive match adds it back. No match → not included.
 */
export function matchPatternList(patterns: string[], value: string): { included: boolean; decidingIndex: number | null } {
  let included = false;
  let decidingIndex: number | null = null;
  patterns.forEach((p, i) => {
    if (bodyMatches(p, value)) {
      included = !p.startsWith("!");
      decidingIndex = i;
    }
  });
  return { included, decidingIndex };
}

// ─── Trigger evaluation ───────────────────────────────────────────────────────

const FILTER_FIELDS: [FilterKey, keyof WorkflowTriggerEvent][] = [
  ["branches", "branches"],
  ["branches-ignore", "branchesIgnore"],
  ["tags", "tags"],
  ["tags-ignore", "tagsIgnore"],
  ["paths", "paths"],
  ["paths-ignore", "pathsIgnore"],
];

const PR_EVENTS = new Set(["pull_request", "pull_request_target"]);
export const PR_DEFAULT_TYPES = ["opened", "synchronize", "reopened"];

/** Activity types that start a run: the `types:` list, or GitHub's default for pull request events. */
export function effectiveTypes(spec: WorkflowTriggerEvent): string[] | undefined {
  return spec.types ?? (PR_EVENTS.has(spec.event) ? PR_DEFAULT_TYPES : undefined);
}

/** Every cron in the workflow, in YAML order. */
export function listCrons(triggers: WorkflowTriggers): string[] {
  return triggers.events.flatMap((e) => e.crons ?? []);
}

interface Check {
  pass: boolean;
  value: string;
  tone: TriggerTone;
  /** Sentence for the verdict; empty when there is nothing worth saying. */
  reason: string;
}

const NOT_CHECKED: Check = { pass: true, value: "not checked", tone: "muted", reason: "" };
const NOT_USED: Check = { pass: true, value: "not used for this event", tone: "muted", reason: "" };

function patternsOf(spec: WorkflowTriggerEvent, key: FilterKey): string[] | undefined {
  const field = FILTER_FIELDS.find(([k]) => k === key)?.[1];
  return field ? (spec[field] as string[] | undefined) : undefined;
}

function listConsidered(spec: WorkflowTriggerEvent): ConsideredPattern[] {
  return FILTER_FIELDS.flatMap(([key]) =>
    (patternsOf(spec, key) ?? []).map((pattern) => ({ filter: key, pattern, matches: [], evaluated: false, deciding: false })),
  );
}

function markConsidered(considered: ConsideredPattern[], key: FilterKey, values: string[], deciding: Set<number>) {
  considered
    .filter((c) => c.filter === key)
    .forEach((c, i) => {
      c.evaluated = true;
      c.matches = values.filter((v) => bodyMatches(c.pattern, v));
      c.deciding = deciding.has(i);
    });
}

function configError(spec: WorkflowTriggerEvent): { error: string; step: "ref" | "paths" } | null {
  const pairs: [keyof WorkflowTriggerEvent, keyof WorkflowTriggerEvent, string, "ref" | "paths"][] = [
    ["branches", "branchesIgnore", "branches", "ref"],
    ["tags", "tagsIgnore", "tags", "ref"],
    ["paths", "pathsIgnore", "paths", "paths"],
  ];
  for (const [a, b, name, step] of pairs) {
    if (spec[a] && spec[b]) {
      return {
        error: `GitHub rejects this file: "${spec.event}" uses both ${name} and ${name}-ignore, which can't be combined. Use ${name} with "!" patterns to leave things out.`,
        step,
      };
    }
  }
  return null;
}

/** Check a ref (branch or tag name) against one include or ignore list. */
function checkRef(spec: WorkflowTriggerEvent, key: FilterKey, name: string, what: string, considered: ConsideredPattern[]): Check {
  const patterns = patternsOf(spec, key) ?? [];
  const { included, decidingIndex } = matchPatternList(patterns, name);
  markConsidered(considered, key, [name], new Set(decidingIndex === null ? [] : [decidingIndex]));
  const decider = decidingIndex === null ? null : patterns[decidingIndex];
  if (!key.endsWith("-ignore")) {
    if (included) return { pass: true, tone: "accent", value: `matched by ${decider}`, reason: `The ${what} "${name}" matches "${decider}" in ${key}.` };
    return decider
      ? { pass: false, tone: "warn", value: `left out by ${decider}`, reason: `The ${what} "${name}" is left out by "${decider}" in ${key}.` }
      : { pass: false, tone: "warn", value: `not in ${key}`, reason: `The ${what} "${name}" does not match any pattern in ${key}.` };
  }
  if (included) return { pass: false, tone: "warn", value: `ignored by ${decider}`, reason: `The ${what} "${name}" matches "${decider}" in ${key}, so it is ignored.` };
  return { pass: true, tone: "accent", value: "not ignored", reason: `The ${what} "${name}" is not in ${key}.` };
}

function checkBranch(spec: WorkflowTriggerEvent, name: string, what: string, considered: ConsideredPattern[]): Check | null {
  if (spec.branches) return checkRef(spec, "branches", name, what, considered);
  if (spec.branchesIgnore) return checkRef(spec, "branches-ignore", name, what, considered);
  return null;
}

function checkPaths(spec: WorkflowTriggerEvent, files: string[], considered: ConsideredPattern[]): Check {
  const key: FilterKey | null = spec.paths ? "paths" : spec.pathsIgnore ? "paths-ignore" : null;
  if (!key) return { pass: true, tone: "muted", value: "no path filter", reason: "" };
  if (files.length === 0) {
    markConsidered(considered, key, [], new Set());
    return { pass: false, tone: "warn", value: "no files given", reason: `There is a ${key} filter, so GitHub needs the changed files to decide. Add at least one file.` };
  }
  const patterns = patternsOf(spec, key) ?? [];
  const results = files.map((file) => ({ file, ...matchPatternList(patterns, file) }));
  const decidedBy = (rs: typeof results) => new Set(rs.flatMap((r) => (r.decidingIndex === null ? [] : [r.decidingIndex])));

  if (key === "paths") {
    const hits = results.filter((r) => r.included);
    if (hits.length > 0) {
      markConsidered(considered, key, files, decidedBy(hits.slice(0, 1)));
      const first = hits[0];
      return {
        pass: true,
        tone: "accent",
        value: `${hits.length} of ${files.length} files match`,
        reason: `"${first.file}" matches "${patterns[first.decidingIndex ?? 0]}" in paths. One matching file is enough.`,
      };
    }
    markConsidered(considered, key, files, decidedBy(results));
    const dropped = results.find((r) => r.decidingIndex !== null);
    return {
      pass: false,
      tone: "warn",
      value: "no file matches",
      reason: dropped
        ? `No changed file is left after the paths patterns. "${dropped.file}" is left out by "${patterns[dropped.decidingIndex ?? 0]}".`
        : "No changed file matches the paths patterns.",
    };
  }

  const kept = results.filter((r) => !r.included);
  if (kept.length > 0) {
    markConsidered(considered, key, files, decidedBy(kept.slice(0, 1)));
    return {
      pass: true,
      tone: "accent",
      value: `${kept.length} of ${files.length} files not ignored`,
      reason: `"${kept[0].file}" is not ignored. paths-ignore only skips a run when every changed file is ignored.`,
    };
  }
  markConsidered(considered, key, files, decidedBy(results));
  return { pass: false, tone: "warn", value: `all ${files.length} files ignored`, reason: "Every changed file matches paths-ignore, so the run is skipped." };
}

function step(id: TriggerStep["id"], label: string, check: Check): TriggerStep {
  return { id, label, value: check.value, tone: check.tone };
}

function joinReasons(...reasons: string[]): string {
  return reasons.filter(Boolean).join(" ");
}

/** Plain-English notes for events that are not started by a push or a pull request. */
const EVENT_NOTES: Record<string, { outcome: string; text: string }> = {
  workflow_dispatch: {
    outcome: "Runs when started by hand",
    text: "This workflow runs when someone starts it by hand: the Run workflow button, the API, or gh workflow run. You pick the branch or tag at that time. Branch and path filters do not apply.",
  },
  repository_dispatch: {
    outcome: "Runs on an API call",
    text: "This workflow starts when a tool calls GitHub's repository dispatch API, for example a webhook from another system. It always uses the workflow file on the default branch.",
  },
  workflow_call: {
    outcome: "Runs when called",
    text: "This workflow never starts by itself. It runs when another workflow calls it with uses:, and it gets the caller's event and branch.",
  },
  schedule: {
    outcome: "Runs on its schedule",
    text: "This workflow runs on its cron schedule (UTC), not on pushes. Scheduled runs only use the workflow file on the default branch, so the branch and files you pick here do not matter.",
  },
};

/** Would `input` start this workflow? Steps follow Event → Ref filter → Path filter → Outcome. */
export function evaluateTrigger(triggers: WorkflowTriggers, input: TriggerInput): TriggerResult {
  const spec = triggers.events.find((e) => e.event === input.event);
  if (!spec) {
    const listed = triggers.events.map((e) => e.event).join(", ") || "nothing";
    return {
      runs: false,
      steps: [
        { id: "event", label: "Event", value: `${input.event} · not listed`, tone: "danger" },
        step("ref", "Ref filter", NOT_CHECKED),
        step("paths", "Path filter", NOT_CHECKED),
        { id: "outcome", label: "Outcome", value: "Does not run", tone: "danger" },
      ],
      verdict: `This workflow does not listen for ${input.event}, so it never runs for it. It listens for: ${listed}.`,
      considered: [],
    };
  }

  const considered = listConsidered(spec);
  const isPr = PR_EVENTS.has(spec.event);
  const types = effectiveTypes(spec);
  const activity = input.activityType ?? (isPr ? "opened" : undefined);
  const typeOk = !types || !activity || types.includes(activity);
  const eventStep: TriggerStep = {
    id: "event",
    label: "Event",
    value: activity && types ? `${spec.event} · ${activity}` : spec.event,
    tone: typeOk ? "accent" : "warn",
  };
  const typeReason = !typeOk
    ? `It only runs for these ${spec.event} activity types: ${types?.join(", ")}. "${activity}" is not one of them.`
    : isPr && !spec.types
      ? `With no types: list, ${spec.event} runs for ${PR_DEFAULT_TYPES.join(", ")}.`
      : spec.types
        ? `It only runs for these ${spec.event} activity types: ${spec.types.join(", ")}.`
        : "";

  const broken = configError(spec);
  if (broken) {
    const bad: Check = { pass: false, tone: "danger", value: "config error", reason: "" };
    return {
      runs: false,
      steps: [
        eventStep,
        step("ref", "Ref filter", broken.step === "ref" ? bad : NOT_CHECKED),
        step("paths", "Path filter", broken.step === "paths" ? bad : NOT_CHECKED),
        { id: "outcome", label: "Outcome", value: "Invalid workflow file", tone: "danger" },
      ],
      verdict: broken.error,
      considered,
    };
  }

  const note = EVENT_NOTES[spec.event];
  if (note || !(spec.event === "push" || isPr || spec.event === "workflow_run")) {
    const runs = typeOk;
    const crons = spec.event === "schedule" && spec.crons?.length ? ` Schedule: ${spec.crons.map(describeCron).join("; ")}.` : "";
    const text = note ? note.text : `This workflow runs on ${spec.event} events. Branch and path filters do not apply to this event.`;
    return {
      runs,
      steps: [
        eventStep,
        step("ref", "Ref filter", NOT_USED),
        step("paths", "Path filter", NOT_USED),
        runs
          ? { id: "outcome", label: "Outcome", value: note?.outcome ?? "Runs", tone: note ? "accent" : "success" }
          : { id: "outcome", label: "Outcome", value: "Skipped", tone: "warn" },
      ],
      verdict: runs ? joinReasons(text + crons, typeReason) : `This workflow does not run. ${typeReason}`,
      considered,
    };
  }

  let ref: Check;
  let paths: Check;
  let extra = "";
  if (spec.event === "push") {
    const isTag = input.ref.kind === "tag";
    const hasBranchFilter = !!(spec.branches || spec.branchesIgnore);
    const hasTagFilter = !!(spec.tags || spec.tagsIgnore);
    if (isTag) {
      ref = hasTagFilter
        ? checkRef(spec, spec.tags ? "tags" : "tags-ignore", input.ref.name, "tag", considered)
        : hasBranchFilter
          ? { pass: false, tone: "warn", value: "branch filters only", reason: "Only branch filters are set, so pushing a tag does not run this workflow." }
          : { pass: true, tone: "muted", value: "any branch or tag", reason: "" };
      paths = spec.paths || spec.pathsIgnore ? { pass: true, tone: "muted", value: "not used for tags", reason: "GitHub does not check path filters when a tag is pushed." } : NOT_USED;
    } else {
      ref = hasBranchFilter
        ? (checkBranch(spec, input.ref.name, "branch", considered) as Check)
        : hasTagFilter
          ? { pass: false, tone: "warn", value: "tag filters only", reason: "Only tag filters are set, so pushing to a branch does not run this workflow." }
          : { pass: true, tone: "muted", value: "any branch or tag", reason: "" };
      paths = checkPaths(spec, input.changedFiles, considered);
    }
  } else if (isPr) {
    ref = checkBranch(spec, input.ref.name, "base branch", considered) ?? { pass: true, tone: "muted", value: "any base branch", reason: "" };
    if (spec.branches || spec.branchesIgnore) extra = "For pull requests, branch filters check the base branch: the branch the pull request merges into.";
    paths = checkPaths(spec, input.changedFiles, considered);
  } else {
    // workflow_run: branch filters check the branch the other workflow ran on; there are no path filters.
    ref = checkBranch(spec, input.ref.name, "branch", considered) ?? { pass: true, tone: "muted", value: "any branch", reason: "" };
    paths = NOT_USED;
    const after = spec.workflows?.length ? spec.workflows.join(", ") : "the listed workflows";
    extra = `It starts after ${after} runs, and only uses the workflow file on the default branch.`;
  }

  const runs = typeOk && ref.pass && paths.pass;
  const outcome: TriggerStep = runs
    ? { id: "outcome", label: "Outcome", value: "Runs", tone: "success" }
    : { id: "outcome", label: "Outcome", value: "Skipped", tone: "warn" };
  const noFilters = !ref.reason && !paths.reason;
  const verdict = runs
    ? joinReasons(noFilters ? `This workflow runs on every ${spec.event} event. It has no branch or path filters.` : "This workflow runs.", ref.reason, paths.reason, typeReason, extra)
    : joinReasons("This workflow does not run.", typeOk ? "" : typeReason, ref.pass ? "" : ref.reason, paths.pass ? "" : paths.reason, extra);

  return {
    runs,
    steps: [eventStep, step("ref", isPr ? "Base branch filter" : "Ref filter", ref), step("paths", "Path filter", paths), outcome],
    verdict,
    considered,
  };
}

// ─── Cron (5-field POSIX, UTC) ────────────────────────────────────────────────

interface CronField {
  values: number[];
  /** Field starts with `*`. Like Vixie cron, day-of-month and day-of-week are only ORed when neither does. */
  star: boolean;
}

export interface ParsedCron {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const FIELD_RANGES: { min: number; max: number; names?: string[]; offset?: number }[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTH_NAMES, offset: 1 },
  { min: 0, max: 7, names: DAY_NAMES, offset: 0 },
];

function parseField(raw: string, index: number): CronField | null {
  const { min, names, offset = 0 } = FIELD_RANGES[index];
  const isDow = index === 4;
  const max = FIELD_RANGES[index].max;
  const toNum = (s: string): number | null => {
    if (/^\d+$/.test(s)) return Number(s);
    const i = names?.findIndex((n) => n.slice(0, 3).toLowerCase() === s.toLowerCase()) ?? -1;
    return i >= 0 ? i + offset : null;
  };
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    const m = /^(?:(\*)|([a-z0-9]+)(?:-([a-z0-9]+))?)(?:\/(\d+))?$/i.exec(part);
    if (!m) return null;
    const stepBy = m[4] === undefined ? 1 : Number(m[4]);
    let lo: number | null;
    let hi: number | null;
    if (m[1]) {
      lo = min;
      hi = isDow ? 6 : max;
    } else {
      lo = toNum(m[2]);
      hi = m[3] !== undefined ? toNum(m[3]) : m[4] !== undefined ? (isDow ? 6 : max) : lo;
    }
    if (lo === null || hi === null || stepBy < 1 || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += stepBy) values.add(isDow && v === 7 ? 0 : v);
  }
  return { values: [...values].sort((a, b) => a - b), star: raw.startsWith("*") };
}

/** Parse a 5-field cron expression. Returns null when it is not valid. */
export function parseCron(expr: string): ParsedCron | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const fields = parts.map((p, i) => parseField(p, i));
  if (fields.some((f) => f === null)) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as CronField[];
  return { minute, hour, dayOfMonth, month, dayOfWeek };
}

function dayMatches(c: ParsedCron, date: Date): boolean {
  const dom = c.dayOfMonth.values.includes(date.getUTCDate());
  const dow = c.dayOfWeek.values.includes(date.getUTCDay());
  return c.dayOfMonth.star || c.dayOfWeek.star ? dom && dow : dom || dow;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** The next `count` run times strictly after `from` (UTC). Returns [] for an invalid expression. */
export function nextCronRuns(expr: string, from: Date, count: number): Date[] {
  const c = parseCron(expr);
  if (!c || count <= 0 || Number.isNaN(from.getTime())) return [];
  const startMs = Math.floor(from.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const start = new Date(startMs);
  const out: Date[] = [];
  let day = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  // 28 years covers every weekday/date combination, including 29 February.
  for (let i = 0; i < 366 * 28; i++, day += DAY_MS) {
    const date = new Date(day);
    if (!c.month.values.includes(date.getUTCMonth() + 1) || !dayMatches(c, date)) continue;
    for (const h of c.hour.values) {
      for (const m of c.minute.values) {
        const t = day + h * 60 * MINUTE_MS + m * MINUTE_MS;
        if (t < startMs) continue;
        out.push(new Date(t));
        if (out.length === count) return out;
      }
    }
  }
  return out;
}

// ─── Cron → plain English ─────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, "0");

function joinList(items: string[], max = 6): string {
  if (items.length > max) return `${items.slice(0, max).join(", ")} and ${items.length - max} more`;
  return items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** [1,2,3,4,5] → ["1 to 5"]; runs of three or more become a range. */
function ranges(values: number[], label: (n: number) => string): string[] {
  const out: string[] = [];
  for (let i = 0; i < values.length; ) {
    let j = i;
    while (j + 1 < values.length && values[j + 1] === values[j] + 1) j++;
    if (j - i >= 2) out.push(`${label(values[i])} to ${label(values[j])}`);
    else for (let k = i; k <= j; k++) out.push(label(values[k]));
    i = j + 1;
  }
  return out;
}

/** n when values are exactly 0, n, 2n, … up to the field's end (a step such as every 15 minutes). */
function evenStep(values: number[], size: number): number | null {
  if (values.length < 2 || values[0] !== 0) return null;
  const n = values[1];
  const ok = values.every((v, i) => v === i * n) && values[values.length - 1] + n >= size;
  return ok ? n : null;
}

function hourWindow(hours: number[]): string {
  if (hours.length === 24) return "";
  const lo = hours[0];
  const hi = hours[hours.length - 1];
  if (hi - lo + 1 === hours.length) return `, from ${pad(lo)}:00 to ${pad(hi)}:59 UTC`;
  return `, during hours ${joinList(hours.map(pad))} UTC`;
}

/** "every 15 minutes" (a repeat) or "at 03:00 UTC" (fixed times). */
function timePhrase(c: ParsedCron): { text: string; repeat: boolean } {
  const mins = c.minute.values;
  const hours = c.hour.values;
  const minStep = evenStep(mins, 60);
  if (mins.length === 60) return { text: `every minute${hourWindow(hours)}`, repeat: true };
  if (minStep) return { text: `every ${minStep} minutes${hourWindow(hours)}`, repeat: true };
  if (mins.length * hours.length <= 6) {
    const times = hours.flatMap((h) => mins.map((m) => `${pad(h)}:${pad(m)}`));
    return { text: `at ${joinList(times)} UTC`, repeat: false };
  }
  const minuteText = mins.length === 1 ? (mins[0] === 0 ? "on the hour" : `at minute ${mins[0]}`) : `at minutes ${joinList(mins.map(String))}`;
  if (hours.length === 24) return { text: `every hour, ${minuteText}`, repeat: true };
  const hourStep = evenStep(hours, 24);
  if (hourStep) return { text: `every ${hourStep} hours, ${minuteText} (UTC)`, repeat: true };
  return { text: `every hour ${minuteText}${hourWindow(hours)}`, repeat: true };
}

function weekdayPhrase(days: number[]): string {
  if (days.length === 2 && days[0] === 0 && days[1] === 6) return "on Saturday and Sunday";
  const parts = ranges(days, (d) => DAY_NAMES[d]);
  return parts.length === 1 && parts[0].includes(" to ") ? parts[0] : `on ${joinList(parts)}`;
}

function datePhrase(c: ParsedCron): string {
  const dom = c.dayOfMonth.values.length < 31 ? `on day ${joinList(ranges(c.dayOfMonth.values, String))} of the month` : "";
  const dow = c.dayOfWeek.values.length < 7 ? weekdayPhrase(c.dayOfWeek.values) : "";
  let text = dom && dow ? (c.dayOfMonth.star || c.dayOfWeek.star ? `${dow}, if it is also ${dom.replace(/^on /, "")}` : `${dom}, or ${dow.startsWith("on ") ? dow : `on ${dow}`}`) : dom || dow;
  if (c.month.values.length < 12) text = `${text || "every day"} in ${joinList(ranges(c.month.values, (m) => MONTH_NAMES[m - 1]))}`;
  return text;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Plain English for a cron expression, e.g. "Every day at 03:00 UTC". */
export function describeCron(expr: string): string {
  const c = parseCron(expr);
  if (!c) return "Not a valid cron expression";
  const time = timePhrase(c);
  const date = datePhrase(c);
  if (!date) return capitalize(time.repeat ? time.text : `every day ${time.text}`);
  return `${capitalize(time.text)}, ${date}`;
}
