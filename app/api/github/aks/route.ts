import { NextResponse } from "next/server";
import { loadAksConfig } from "@/lib/arc/config";
import { getArcSnapshot, runArcAction } from "@/lib/arc/control";
import type { ArcAction } from "@/lib/arc/types";
import { isSameOriginJson } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** GitHub runners on AKS: `{ snapshot }`, or `{ snapshot: null }` when no cluster is chosen yet. */
export async function GET() {
  const { target } = loadAksConfig();
  if (!target) return NextResponse.json({ snapshot: null });
  try {
    return NextResponse.json({ snapshot: await getArcSnapshot(target) });
  } catch (err) {
    return NextResponse.json({ error: message(err) }, { status: 502 });
  }
}

function parseAction(body: unknown): ArcAction | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.namespace !== "string") return null;
  if (b.action === "remove-failed" && typeof b.runner === "string") return { action: b.action, namespace: b.namespace, runner: b.runner };
  if (typeof b.set !== "string") return null;
  if (b.action === "pause" || b.action === "resume" || b.action === "finish-labels") return { action: b.action, namespace: b.namespace, set: b.set };
  if (b.action === "set-limits" && typeof b.min === "number" && typeof b.max === "number") {
    return { action: b.action, namespace: b.namespace, set: b.set, min: b.min, max: b.max };
  }
  if (b.action === "set-labels" && Array.isArray(b.labels) && b.labels.every((l) => typeof l === "string")) {
    return { action: b.action, namespace: b.namespace, set: b.set, labels: [...new Set(b.labels)] };
  }
  return null;
}

/**
 * Body: `{ action: "set-limits", namespace, set, min, max }`, `{ action: "set-labels", namespace, set, labels }`,
 * `{ action: "pause" | "resume" | "finish-labels", namespace, set }` or `{ action: "remove-failed", namespace, runner }`. Jobs that are already running always finish.
 */
export async function POST(req: Request) {
  if (!isSameOriginJson(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const action = parseAction(await req.json().catch(() => null));
  if (!action) return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  const { target } = loadAksConfig();
  if (!target) return NextResponse.json({ error: "Choose a cluster first." }, { status: 400 });
  try {
    await runArcAction(target, action);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: message(err) }, { status: 400 });
  }
}
