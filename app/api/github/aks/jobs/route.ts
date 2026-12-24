import { NextResponse } from "next/server";
import { loadAksConfig } from "@/lib/arc/config";
import { getArcJobs } from "@/lib/arc/jobs";

export const dynamic = "force-dynamic";

/** Jobs that ran on AKS, newest first: `{ jobs, clusterError, githubError }`. */
export async function GET() {
  const { target } = loadAksConfig();
  if (!target) return NextResponse.json({ error: "Choose a cluster first." }, { status: 400 });
  try {
    return NextResponse.json(await getArcJobs(target));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
  }
}
