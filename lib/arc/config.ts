/** Server-only: which AKS cluster the AKS runners page reads. Holds names, never credentials. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import path from "path";
import type { AksConfigView, AksTarget } from "./types";

// Both end up in `az` arguments and URLs: no leading dash, no shell or path syntax.
const GROUP_RE = /^[A-Za-z0-9_(][A-Za-z0-9._()-]{0,89}$/;
const CLUSTER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/;

export function targetError(target: AksTarget): string | null {
  if (!GROUP_RE.test(target.resourceGroup)) return "That is not a valid resource group name.";
  return CLUSTER_RE.test(target.cluster) ? null : "That is not a valid cluster name.";
}

export const dataFile = (name: string) => path.join(process.env.FLIGHTDECK_CONFIG_DIR || path.join(homedir(), ".flightdeck"), name);
const configFile = () => dataFile("runner-aks.json");

function readSaved(): AksTarget | null {
  try {
    const raw = JSON.parse(readFileSync(configFile(), "utf8")) as Partial<AksTarget>;
    const target = { resourceGroup: String(raw.resourceGroup ?? ""), cluster: String(raw.cluster ?? "") };
    return targetError(target) ? null : target;
  } catch {
    return null;
  }
}

/** Saved choice, else `RUNNER_AKS_RESOURCE_GROUP` + `RUNNER_AKS_CLUSTER`. */
export function loadAksConfig(): AksConfigView {
  const saved = readSaved();
  if (saved) return { target: saved, source: "settings" };
  const env = { resourceGroup: process.env.RUNNER_AKS_RESOURCE_GROUP ?? "", cluster: process.env.RUNNER_AKS_CLUSTER ?? "" };
  return targetError(env) ? { target: null, source: null } : { target: env, source: "env" };
}

/** null forgets the saved cluster. */
export function saveAksConfig(target: AksTarget | null): void {
  const file = configFile();
  if (!target) return rmSync(file, { force: true });
  const error = targetError(target);
  if (error) throw new Error(error);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify({ resourceGroup: target.resourceGroup, cluster: target.cluster }, null, 2)}\n`, { mode: 0o600 });
}
