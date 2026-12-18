import { NextResponse } from "next/server";
import {
  addRunners,
  createRunnerVm,
  getFleet,
  killRunnerVm,
  listOperations,
  removeRegistration,
  removeRunners,
  setRunnerCount,
  setRunnerLabels,
} from "@/lib/runner/fleet";
import { parseLabels } from "@/lib/runner/fleet-plan";
import type { RunnerFleetAction } from "@/lib/runner/types";
import { isSameOriginJson } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

/** Runner VMs + GitHub registrations. `?only=operations` returns just the background operations (cheap, for polling). */
export async function GET(req: Request) {
  if (new URL(req.url).searchParams.get("only") === "operations") {
    return NextResponse.json({ operations: listOperations() });
  }
  try {
    return NextResponse.json({ fleet: await getFleet() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}

const MAX_IDS = 100;

const isId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100;

function labelsOf(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((l) => typeof l !== "string")) return null;
  return parseLabels((v as string[]).join(","));
}

function idsOf(v: unknown): number[] | null {
  return Array.isArray(v) && v.length > 0 && v.length <= MAX_IDS && v.every(isId) ? (v as number[]) : null;
}

function parseAction(body: unknown): RunnerFleetAction | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const labels = labelsOf(b.labels);
  if ((b.action === "add-runners" || b.action === "set-runner-count") && typeof b.vm === "string" && isCount(b.count) && labels) {
    return { action: b.action, vm: b.vm, count: b.count, labels };
  }
  const runnerIds = idsOf(b.runnerIds);
  if (b.action === "remove-runners" && typeof b.vm === "string" && runnerIds) return { action: "remove-runners", vm: b.vm, runnerIds };
  if (b.action === "set-labels" && runnerIds && labels) return { action: "set-labels", runnerIds, labels };
  if (b.action === "kill" && typeof b.vm === "string" && typeof b.confirm === "string") {
    return { action: "kill", vm: b.vm, confirm: b.confirm };
  }
  if (b.action === "remove-registration" && typeof b.runnerId === "number" && Number.isInteger(b.runnerId)) {
    return { action: "remove-registration", runnerId: b.runnerId };
  }
  const input = b.input as Record<string, unknown> | undefined;
  if (b.action === "create" && input && typeof input.name === "string" && typeof input.size === "string") {
    const labels = Array.isArray(input.labels) ? input.labels.filter((l): l is string => typeof l === "string") : [];
    return {
      action: "create",
      input: { name: input.name.trim(), size: input.size.trim(), labels: parseLabels(labels.join(",")) },
    };
  }
  return null;
}

/**
 * Body: `{ action: "create", input: { name, size, labels } }`, `{ action: "kill", vm, confirm }`
 * (confirm must equal vm), `{ action: "remove-registration", runnerId }`,
 * `{ action: "add-runners" | "set-runner-count", vm, count, labels }`, `{ action: "remove-runners", vm, runnerIds }`
 * or `{ action: "set-labels", runnerIds, labels }`.
 * Create, kill and runner changes run in the background and return `{ operation }`; set-labels returns `{ failed }`.
 */
export async function POST(req: Request) {
  if (!isSameOriginJson(req)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const input = parseAction(await req.json().catch(() => null));
  if (!input) return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  try {
    if (input.action === "create") return NextResponse.json({ operation: await createRunnerVm(input.input) });
    if (input.action === "kill") return NextResponse.json({ operation: await killRunnerVm(input.vm, input.confirm) });
    if (input.action === "add-runners") return NextResponse.json({ operation: await addRunners(input.vm, input.count, input.labels) });
    if (input.action === "remove-runners") return NextResponse.json({ operation: await removeRunners(input.vm, input.runnerIds) });
    if (input.action === "set-runner-count") {
      return NextResponse.json({ operation: await setRunnerCount(input.vm, input.count, input.labels) });
    }
    if (input.action === "set-labels") return NextResponse.json(await setRunnerLabels(input.runnerIds, input.labels));
    await removeRegistration(input.runnerId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}
