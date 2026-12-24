import { NextResponse } from "next/server";
import { loadAksConfig } from "@/lib/arc/config";
import { getAksDetails, runManageAction } from "@/lib/arc/manage";
import { parseManageAction } from "@/lib/arc/manage-plan";
import { isSameOriginJson } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Slower Azure reads for the cluster settings: `{ upgrades, window }`. */
export async function GET() {
  const { target } = loadAksConfig();
  if (!target) return NextResponse.json({ error: "Choose a cluster first." }, { status: 400 });
  try {
    return NextResponse.json(await getAksDetails(target));
  } catch (err) {
    return NextResponse.json({ error: message(err) }, { status: 502 });
  }
}

/**
 * Body: a `ManageAction` (lib/arc/types.ts). Changes that would stop a running job are refused. Azure changes return once
 * Azure has accepted them; the snapshot then shows their progress.
 */
export async function POST(req: Request) {
  if (!isSameOriginJson(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const action = parseManageAction(await req.json().catch(() => null));
  if (!action) return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  const { target } = loadAksConfig();
  if (!target) return NextResponse.json({ error: "Choose a cluster first." }, { status: 400 });
  try {
    await runManageAction(target, action);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json({ error: message(err) }, { status: 400 });
  }
}
