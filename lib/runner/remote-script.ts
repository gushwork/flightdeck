/**
 * Python 3 snapshot script run on the runner VM over `ssh … python3 -`, as the runner user.
 * Prints one JSON document (see `RawSnapshot` in `parse.ts`). Read-only: it only reads /proc, each runner
 * folder's `.runner`, `.service` and `_diag/*.log`, and `ps` / `pm2 jlist` / `systemctl` output.
 * Runner folders: `~/actions-runner` (the VM's first runner) and `~/runners/<name>` (added by Flightdeck).
 */
export const REMOTE_SNAPSHOT_SCRIPT = String.raw`import glob, json, os, re, subprocess, sys, time

HOME = os.path.expanduser("~")
TS = re.compile(r"^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)Z ")


def sh(cmd):
    try:
        return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""


def cmd(args):
    try:
        return subprocess.run(args, capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""


def read(path):
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as f:
            return f.read()
    except OSError:
        return ""


def inside(path, d):
    return bool(path) and (path == d or path.startswith(d + "/"))


def processes():
    out = []
    for line in sh("ps -eo pid=,etimes=,args=").splitlines():
        parts = line.split(None, 2)
        if len(parts) != 3 or "grep" in parts[2]:
            continue
        try:
            exe = os.path.realpath("/proc/%s/exe" % parts[0])
        except OSError:
            exe = ""
        out.append({"pid": int(parts[0]), "elapsedSec": int(parts[1]), "args": parts[2], "exe": exe})
    return out


def proc_in(procs, d, pattern):
    for p in procs:
        if re.search(pattern, p["args"]) and (inside(p["exe"], d) or (d + "/") in p["args"]):
            return {"pid": p["pid"], "elapsedSec": p["elapsedSec"]}
    return None


def pm2_apps():
    # pm2 prints "[PM2] Spawning…" lines first when its daemon was not running.
    for line in reversed(sh("pm2 jlist 2>/dev/null").splitlines()):
        if line.startswith("[{") or line == "[]":
            try:
                return json.loads(line)
            except ValueError:
                pass
    return []


def pm2_for(apps, d):
    for p in apps:
        env = p.get("pm2_env", {})
        if inside(env.get("pm_cwd"), d) or inside(env.get("pm_exec_path"), d):
            return {
                "kind": "pm2",
                "name": p.get("name"),
                "status": env.get("status"),
                "restarts": env.get("restart_time"),
            }
    return None


def systemd_for(d):
    unit = read(os.path.join(d, ".service")).strip()
    if not unit:
        return None
    restarts = cmd(["systemctl", "show", "-p", "NRestarts", "--value", unit]).strip()
    return {
        "kind": "systemd",
        "name": unit,
        "status": cmd(["systemctl", "is-active", unit]).strip() or None,
        "restarts": int(restarts) if restarts.isdigit() else None,
    }


def worker_record(path):
    text = read(path)
    lines = text.splitlines()
    stamps = [m.group(1) for m in (TS.match(l) for l in lines) if m]
    rec = {
        "file": os.path.basename(path),
        "startedAt": stamps[0] if stamps else None,
        "endedAt": stamps[-1] if stamps else None,
        "finished": "Job completed." in text,
        "version": (re.search(r"Worker\] Version: (\S+)", text) or [None, None])[1],
    }
    marker = text.find("Job message:")
    brace = text.find("{", marker) if marker >= 0 else -1
    if brace < 0:
        return rec
    try:
        msg, _ = json.JSONDecoder().raw_decode(text[brace:])
    except ValueError:
        return rec
    gh = {}
    for item in ((msg.get("contextData") or {}).get("github") or {}).get("d", []):
        if isinstance(item.get("v"), str):
            gh[item["k"]] = item["v"]
    rec.update(
        planId=(msg.get("plan") or {}).get("planId"),
        jobId=msg.get("jobId"),
        name=msg.get("jobDisplayName"),
        repo=gh.get("repository"),
        workflow=gh.get("workflow"),
        runId=gh.get("run_id"),
        runNumber=gh.get("run_number"),
        runAttempt=gh.get("run_attempt"),
        event=gh.get("event_name"),
        ref=gh.get("ref"),
        sha=gh.get("sha"),
        actor=gh.get("actor"),
    )
    return rec


def runner_events(diag):
    keep = re.compile(r"Job request 0 for plan|Terminal\] WRITE LINE: .*(Running job|completed with result|Listening for Jobs)")
    out = []
    for path in sorted(glob.glob(os.path.join(diag, "Runner_*.log"))):
        out += [l for l in read(path).splitlines() if keep.search(l)]
    return out[-3000:]


def runner(d, procs, apps):
    config = {}
    try:
        config = json.loads(read(os.path.join(d, ".runner")))
    except ValueError:
        pass
    diag = os.path.join(d, "_diag")
    return {
        "dir": d,
        "runnerName": config.get("agentName"),
        "runnerUrl": config.get("gitHubUrl"),
        "listener": proc_in(procs, d, r"Runner\.Listener run"),
        "worker": proc_in(procs, d, r"Runner\.Worker"),
        "supervisor": pm2_for(apps, d) or systemd_for(d),
        "runnerEvents": runner_events(diag),
        "workers": [worker_record(p) for p in sorted(glob.glob(os.path.join(diag, "Worker_*.log")))[-60:]],
    }


dirs = [d for d in [os.path.join(HOME, "actions-runner")] + sorted(glob.glob(os.path.join(HOME, "runners", "*")))
        if os.path.isfile(os.path.join(d, ".runner"))]
procs = processes()
apps = pm2_apps()

mem = {}
for line in read("/proc/meminfo").splitlines():
    k, _, v = line.partition(":")
    mem[k] = int(v.split()[0]) * 1024 if v.split() else 0
disk = os.statvfs("/")
print(json.dumps({
    "collectedAt": int(time.time() * 1000),
    "hostname": sh("hostname").strip(),
    "vmUptimeSec": int(float(read("/proc/uptime").split()[0] or 0)),
    "load": [float(x) for x in read("/proc/loadavg").split()[:3]],
    "cpus": os.cpu_count(),
    "memTotal": mem.get("MemTotal"),
    "memAvailable": mem.get("MemAvailable"),
    "diskTotal": disk.f_blocks * disk.f_frsize,
    "diskFree": disk.f_bavail * disk.f_frsize,
    "runners": [runner(d, procs, apps) for d in dirs],
}))
`;
