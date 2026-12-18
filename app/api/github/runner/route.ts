import { NextResponse } from "next/server";
import { getVmSnapshot } from "@/lib/runner/fleet";
import { getRunnerSnapshot } from "@/lib/runner/ssh";

export const dynamic = "force-dynamic";

/** Azure VM names: letters, digits, dots, dashes, underscores. */
const VM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Live status + job history of a self-hosted runner VM (read over SSH).
 * `?vm=<name>` reads that VM from the runner resource group; without it, the VM set in Settings.
 */
export async function GET(req: Request) {
  const vm = new URL(req.url).searchParams.get("vm");
  if (vm !== null && !VM_NAME_RE.test(vm)) {
    return NextResponse.json({ error: "Invalid VM name" }, { status: 400 });
  }
  try {
    return NextResponse.json({ snapshot: vm ? await getVmSnapshot(vm) : await getRunnerSnapshot() });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
