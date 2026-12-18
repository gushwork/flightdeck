import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { connectionTarget, loadConfig } from "./config";
import { run } from "./exec";
import { buildSnapshot, type RawSnapshot } from "./parse";
import { REMOTE_SNAPSHOT_SCRIPT } from "./remote-script";
import type { RunnerSnapshot } from "./types";

const CACHE_TTL_MS = 4_000;
const SSH_TIMEOUT_MS = 25_000;
const AZ_TIMEOUT_MS = 60_000;
/** `az ssh` certificates live ~1h; re-mint well before expiry. */
const CERT_MAX_AGE_MS = 45 * 60_000;

const ACCESS_HINT =
  "Needs `az login` as a user with the 'Virtual Machine Administrator Login' role on the VM, and the AADSSHLoginForLinux extension on the VM.";

let keyDir: string | null = null;
/** One ssh config (and key folder) per host, so VMs polled side by side never overwrite each other's cert. */
const sshConfigs = new Map<string, { file: string; mintedAt: number }>();

/**
 * `az ssh config` mints a short-lived Entra ID certificate from the `az login` session and writes an
 * ssh config (login user, cert, key) for the host. Reused until near expiry so polls skip the `az` call.
 */
async function ensureSshConfig(host: string): Promise<string> {
  const known = sshConfigs.get(host);
  if (known && Date.now() - known.mintedAt < CERT_MAX_AGE_MS) return known.file;
  if (!keyDir) {
    const dir = mkdtempSync(path.join(tmpdir(), "flightdeck-azssh-"));
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    keyDir = dir;
  }
  // Host already passed hostError (letters, digits, dots, dashes, colons); colons are not safe in every path.
  const hostDir = path.join(keyDir, host.replace(/[^A-Za-z0-9.-]/g, "_"));
  mkdirSync(hostDir, { recursive: true, mode: 0o700 }); // az writes the config file but will not create its folder
  const file = path.join(hostDir, "config");
  const args = ["ssh", "config", "--ip", host, "--file", file, "--keys-destination-folder", path.join(hostDir, "keys")];
  try {
    await run("az", [...args, "--overwrite", "--only-show-errors"], AZ_TIMEOUT_MS);
  } catch (err) {
    throw new Error(`az ssh config failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  sshConfigs.set(host, { file, mintedAt: Date.now() });
  return file;
}

/** Runs `remote` on `host` with `script` on its stdin. `remote` is a fixed command; values travel in the script. */
async function sshExec(host: string, remote: string, script: string, timeoutMs: number): Promise<string> {
  const config = await ensureSshConfig(host);
  const args = [
    "-F", config,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=5",
    "-o", "LogLevel=ERROR",
    "-o", "BatchMode=yes",
    "-o", "IdentitiesOnly=yes",
    host,
    remote,
  ];
  try {
    return await run("ssh", args, timeoutMs, script);
  } catch (err) {
    sshConfigs.delete(host); // re-mint next time in case the cert was revoked or roles changed
    const detail = err instanceof Error ? err.message : String(err);
    const hint = /Permission denied|sudo:/.test(detail)
      ? ` ${ACCESS_HINT}`
      : /timed out|Connection refused|No route/i.test(detail)
        ? " If your IP is not on the SSH allowlist, add it in Runner → SSH access."
        : "";
    throw new Error(`SSH to ${host} failed: ${detail}.${hint}`);
  }
}

function runSsh(host: string, user: string): Promise<string> {
  // Login is the Entra identity; the runner (and its pm2) live under `user`.
  return sshExec(host, `sudo -n -u ${user} -H python3 -`, REMOTE_SNAPSHOT_SCRIPT, SSH_TIMEOUT_MS);
}

/**
 * Runs a root script on a runner VM (`sudo -n bash -s` or `sudo -n python3 -`), script on stdin so
 * tokens never reach a command line here. `host` must come from Azure (a fleet VM's public IP).
 */
export function runRootScript(host: string, interpreter: "bash" | "python3", script: string, timeoutMs: number): Promise<string> {
  const target = connectionTarget({ ...loadConfig(), host });
  return sshExec(target.host, interpreter === "bash" ? "sudo -n bash -s" : "sudo -n python3 -", script, timeoutMs);
}

let lastRunnerUrl: string | null = null;

/** Registration URL from the last successful snapshot (lets the fleet find its GitHub scope with no setting). */
export function knownRunnerUrl(): string | null {
  return lastRunnerUrl;
}

async function collect(host: string, user: string): Promise<RunnerSnapshot> {
  const snapshot = buildSnapshot(JSON.parse(await runSsh(host, user)) as RawSnapshot);
  lastRunnerUrl = snapshot.runnerUrl ?? lastRunnerUrl;
  return snapshot;
}

const cache = new Map<string, { at: number; value: RunnerSnapshot }>();
const inflight = new Map<string, Promise<RunnerSnapshot>>();

/** Drop the cached snapshots (e.g. after the host changes in Settings). */
export function clearRunnerCache(): void {
  cache.clear();
}

/**
 * Snapshot of the configured runner VM, or of `host` (a fleet VM's public IP, looked up server side).
 * One SSH round-trip per host is shared by every poller within CACHE_TTL_MS.
 */
export async function getRunnerSnapshot(host?: string): Promise<RunnerSnapshot> {
  const cfg = loadConfig();
  const target = connectionTarget(host ? { ...cfg, host } : cfg);
  const hit = cache.get(target.host);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  let pending = inflight.get(target.host);
  if (!pending) {
    pending = collect(target.host, target.user)
      .then((value) => {
        cache.set(target.host, { at: Date.now(), value });
        return value;
      })
      .finally(() => inflight.delete(target.host));
    inflight.set(target.host, pending);
  }
  return pending;
}
