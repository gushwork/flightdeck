import { NextResponse } from "next/server";
import { getVmPrice } from "@/lib/arc/price";

export const dynamic = "force-dynamic";

/** `?size=&region=`: `{ regular, spot }` in US dollars an hour, from Azure's public price list. */
export async function GET(req: Request) {
  const query = new URL(req.url).searchParams;
  try {
    return NextResponse.json(await getVmPrice(query.get("size") ?? "", query.get("region") ?? ""));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
