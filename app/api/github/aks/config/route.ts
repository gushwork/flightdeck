import { NextResponse } from "next/server";
import { loadAksConfig, saveAksConfig } from "@/lib/arc/config";
import { listClusters } from "@/lib/arc/kube";
import { isSameOriginJson } from "@/lib/same-origin";

export const dynamic = "force-dynamic";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The chosen cluster and every AKS cluster your az login can see. */
export async function GET() {
  try {
    return NextResponse.json({ config: loadAksConfig(), clusters: await listClusters() });
  } catch (err) {
    return NextResponse.json({ config: loadAksConfig(), clusters: [], error: message(err) }, { status: 502 });
  }
}

/** Body: `{ resourceGroup, cluster }`, or `{ cluster: null }` to forget the saved choice. */
export async function PUT(req: Request) {
  // The choice decides which cluster gets your Azure sign-in.
  if (!isSameOriginJson(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { resourceGroup?: unknown; cluster?: unknown } | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  try {
    saveAksConfig(body.cluster === null ? null : { resourceGroup: String(body.resourceGroup ?? ""), cluster: String(body.cluster ?? "") });
    return NextResponse.json({ config: loadAksConfig() });
  } catch (err) {
    return NextResponse.json({ error: message(err) }, { status: 400 });
  }
}
