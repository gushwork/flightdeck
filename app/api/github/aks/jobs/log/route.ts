import { NextResponse } from "next/server";
import { loadAksConfig } from "@/lib/arc/config";
import { getArcJobLog } from "@/lib/arc/jobs";

export const dynamic = "force-dynamic";

/** `?id=` a job from `/api/github/aks/jobs`. Returns `{ text, cut }`: the end of its log; `cut` when the start was left out. */
export async function GET(req: Request) {
  const { target } = loadAksConfig();
  const id = new URL(req.url).searchParams.get("id");
  if (!target || !id) return NextResponse.json({ error: "Choose a cluster and a job first." }, { status: 400 });
  try {
    return NextResponse.json(await getArcJobLog(target, id));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
