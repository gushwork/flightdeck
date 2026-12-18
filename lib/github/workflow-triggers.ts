/**
 * Parses a workflow's `on:` block into `WorkflowTriggers` (server-only: uses the `yaml` package).
 *
 * The failsafe schema keeps every scalar as a string, so a tag pattern like `v1.10` or `1.10`
 * is not turned into the number 1.1, and an empty event (`pull_request:`) comes back as "".
 * YAML 1.2 (the yaml lib default) reads the key `on` as the string "on"; a `%YAML 1.1`
 * directive turns it into `true`, so both keys are checked.
 */
import YAML from "yaml";
import type { WorkflowTriggerEvent, WorkflowTriggers } from "./types";

/** YAML key → field on WorkflowTriggerEvent. */
const LIST_FIELDS = {
  branches: "branches",
  "branches-ignore": "branchesIgnore",
  tags: "tags",
  "tags-ignore": "tagsIgnore",
  paths: "paths",
  "paths-ignore": "pathsIgnore",
  types: "types",
  workflows: "workflows",
} as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** A filter list may be written as one string or a sequence; keep only non-empty strings. */
function toStringList(v: unknown): string[] | undefined {
  if (typeof v === "string") return v.trim() ? [v.trim()] : [];
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
}

function readCrons(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((entry) => (isRecord(entry) && typeof entry.cron === "string" ? entry.cron.trim() : ""))
    .filter(Boolean);
}

function readEvent(event: string, config: unknown): WorkflowTriggerEvent {
  const out: WorkflowTriggerEvent = { event };
  if (event === "schedule") {
    out.crons = readCrons(config);
    return out;
  }
  if (!isRecord(config)) return out;
  for (const [key, field] of Object.entries(LIST_FIELDS)) {
    if (!(key in config)) continue;
    const list = toStringList(config[key]);
    if (list) out[field] = list;
  }
  return out;
}

function readOnBlock(on: unknown): WorkflowTriggerEvent[] | null {
  if (typeof on === "string") return on.trim() ? [{ event: on.trim() }] : null;
  if (Array.isArray(on)) {
    return on.filter((e): e is string => typeof e === "string" && e.trim() !== "").map((e) => ({ event: e.trim() }));
  }
  if (!isRecord(on)) return null;
  return Object.entries(on)
    .filter(([, config]) => config !== "false")
    .map(([event, config]) => readEvent(event, config));
}

/** Returns null when the text is not valid YAML or has no usable `on:` block. Never throws. */
export function parseWorkflowTriggers(yamlText: string): WorkflowTriggers | null {
  try {
    const doc: unknown = YAML.parse(yamlText, { schema: "failsafe" });
    if (!isRecord(doc)) return null;
    const events = readOnBlock(doc.on ?? doc.true);
    return events ? { events } : null;
  } catch {
    return null;
  }
}
