import { NextResponse } from "next/server";
import { loadAksConfig } from "@/lib/arc/config";
import { getHelmValues } from "@/lib/arc/manage";

export const dynamic = "force-dynamic";

/** `?namespace=&set=`: `{ values }`, the Helm values (YAML) that match the live runner set. */
export async function GET(req: Request) {
  const { target } = loadAksConfig();
  if (!target) return NextResponse.json({ error: "Choose a cluster first." }, { status: 400 });
  const query = new URL(req.url).searchParams;
  try {
    return NextResponse.json({ values: await getHelmValues(target, query.get("namespace") ?? "", query.get("set") ?? "") });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
