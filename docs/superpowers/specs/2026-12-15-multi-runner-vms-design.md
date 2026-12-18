# Several runners per VM, and runner labels

Date: 2026-12-15 · Area: GitHub → Runner (`/github/runner`)

## Problem

Every runner VM runs one GitHub Actions runner, so a VM takes one job at a time and sits mostly idle. Labels can be set only when a VM is created; there is no way to change them after.

## Goals

1. Run several runners on one VM, and add or remove them per VM: one at a time, or by setting a count.
2. Edit the GitHub labels (`runs-on` targets) of each runner, or of every runner on a VM at once.
3. Show every runner of a VM on the Status and Jobs tabs.

Out of scope: a runner count in the "New runner VM" form, Azure VM tags, Docker-isolated runners.

## Decisions

| Question | Decision |
|---|---|
| What "tags" means | GitHub runner custom labels, changed through GitHub's REST API. Nothing changes on the VM. |
| How runners are added | Both: add one runner, or set a count per VM. Per-runner remove and label editing. |
| The first runner (`~/actions-runner`; on 2026-12-15 both VMs run it as a systemd unit) | Managed like the others: listed, labels editable, removable. |
| How Flightdeck knows which runner is on which VM | Naming rule (below). The VMs list reads only Azure and GitHub; SSH is used only to add or remove. |
| What keeps runners running | pm2 (decided during the build): it restarts a runner that crashes, and `pm2 startup` brings it back after a reboot. Applies to added runners and to the first runner on new VMs. Existing systemd runners are left as they are. |

## Naming and grouping

- The first runner on a VM has the VM's name. Added runners are `<vm>-<n>`, starting at `-2`, using the next number not taken by any VM or runner.
- A GitHub runner belongs to a VM when its name equals the VM name, or equals the VM name plus `-<digits>`. Exact match wins; otherwise the longest matching VM name wins. Runners that match no VM are "registrations without a VM" (orphans), as today.
- One pure function in `lib/runner/fleet-plan.ts` does the grouping. `orphanRunners`, Kill and the VMs list use it.
- On the VM, the first runner lives in `/home/<runner user>/actions-runner`; added runners live in `/home/<runner user>/runners/<name>`. Scripts find a runner's folder by the `agentName` in its `.runner` file, under those two places only, never by name alone.

## Data model (`lib/runner/types.ts`)

- `RunnerVm.runner: GhRunnerInfo | null` → `RunnerVm.runners: GhRunnerInfo[]`: the first runner first, then by number.
- `RunnerVm.capacity: { vcpus: number; memoryGb: number } | null`: from `az vm list-sizes --location <loc>` (`numberOfCores`, `memoryInMB`), cached for 24 hours per location; null when the lookup fails. (`az vm list-skus` gives the same numbers but takes about 80 seconds; `list-sizes` takes about 2.)
- `RunnerOperationKind` adds `"add-runners"` and `"remove-runners"`. `RunnerOperation` gets a `summary` string (for example "Add 2 runners to github-runner-002").
- `RunnerSnapshot.runners: RunnerOnVm[]` with `{ name, state, supervisor, listenerUptimeSec, version, currentJob }`. Existing top-level fields stay: `runnerName` and `runnerUrl` come from the first runner found (the GitHub scope lookup uses `runnerUrl`); `state` is busy if any runner is busy, idle if any listener runs, else offline; `jobs` merges every runner's history.

## Server (`lib/runner/fleet.ts`, `app/api/github/runner/fleet/route.ts`)

New POST actions (same-origin JSON only, like the existing ones):

| Action | Body | Runs |
|---|---|---|
| `add-runners` | `{ vm, count, labels }` | Background operation |
| `remove-runners` | `{ vm, runnerIds }` | Background operation |
| `set-runner-count` | `{ vm, count, labels }` | Works out the difference from fresh data, then runs as `add-runners` or `remove-runners`; nothing to do returns an error that says so |
| `set-labels` | `{ runnerIds, labels }` | Right away; returns `{ ok: true }` |

Limits and checks:

- 0 to 20 runners per VM. Names, labels and IDs pass the existing regexes (`VM_NAME_RE`, `LABEL_RE`, at most 20 labels) before they reach a script or an API path. Every value in a remote script is single-quoted with `shq`.
- One operation per VM at a time (the existing `startOperation` lock covers the new kinds).
- `set-runner-count` removes idle runners, highest number first, and never a busy one. If there are not enough idle runners it fails and says how many are busy.
- `set-labels` takes only runner IDs that belong to a fleet VM (not orphans), and sets each one with `PUT /{scope}/actions/runners/{id}/labels`.
- Kill now deregisters every runner on the VM, and is blocked while any of them is busy.

Adding runners, per runner:

1. Mint a registration token for the runner (`POST /{scope}/actions/runners/registration-token`).
2. One SSH call: `ssh … <host> 'sudo -n bash -s'`, with the script on stdin. The script:
   - downloads the latest `actions/runner` tarball into `/home/<user>/runners/.cache/` once, checks it against the release's published SHA-256, and reuses it for later runners;
   - extracts it into `/home/<user>/runners/<name>` and gives the folder to the runner user;
   - runs `config.sh --unattended --url … --token … --name … --labels …` as the runner user;
   - runs it under pm2 as the runner user (`pm2 start run.sh --name <name>`, `pm2 save`), and enables pm2's boot unit (`pm2 startup systemd -u <user>`) if it is not enabled yet. A VM without pm2 gets `nodejs` and `npm` from apt and pm2 from npm first (the same setup github-runner-001 has).
3. Wait up to 3 minutes for the runner to show as online in GitHub.

Removing runners, per runner:

1. One SSH call as root. The script finds the folder whose `.runner` has that name. If a `Runner.Worker` is running from that folder, the script exits and reports "busy", and that runner is skipped. Otherwise it stops whatever supervises the runner: the systemd unit named in the folder's `.service` file (`svc.sh stop` and `svc.sh uninstall`), a pm2 app whose working folder is that folder (`pm2 delete` and `pm2 save` as the runner user), or a bare `Runner.Listener` process. Then it deletes the folder. That runner's job history goes with the folder.
2. Delete the GitHub registration (`DELETE /{scope}/actions/runners/{id}`).
3. If no folder exists on the VM, only the registration is deleted, and the log says so.

SSH: `lib/runner/ssh.ts` gets a function that runs a root script on a host, using the same per-host `az ssh config` cert as the snapshot, with a 10-minute timeout. The host is the VM's public IP from Azure (the existing `getVmSnapshot` lookup, moved into a shared helper); the browser never sends a host.

## Status and Jobs (`lib/runner/remote-script.ts`, `lib/runner/parse.ts`)

- The snapshot script lists runner folders: `~/actions-runner` and `~/runners/*` that contain a `.runner` file. For each folder it reads the runner name and URL, its `_diag` Runner and Worker logs, and its processes. A process belongs to a folder when `/proc/<pid>/exe` is inside that folder. The pm2 app matches by its working folder.
- `parse.ts` builds the jobs and state of each runner, then merges them: jobs sorted by start time, each tagged with its runner name. The stats cover all runners.
- The Status card shows a list of runners (name, state, current job and elapsed time, supervisor) in place of the single runner name. The header shows "3 runners · 1 busy". The Jobs tab is unchanged apart from the merged history.

## VMs tab (`components/github/runner-fleet.tsx`)

- VM header: name · size · vCPU · memory · "3 runners, 1 busy" · Kill.
- Under it, one row per runner: name, status dot (Idle / Busy / Offline), label chips, **Edit labels**, **Remove**. Remove is disabled while the runner is busy, and confirms inline ("Remove x-3? Stops it and deletes its folder and job history").
- **Change runners** (one form per VM): count and labels for new runners (filled in from the VM's first runner). It previews the result before you apply: "Adds 2 runners: x-3, x-4" or "Removes 1 idle runner: x-3". **Add runner** opens the same form with count + 1.
- **Edit labels**: an inline comma-separated field with an "Apply to all N runners on this VM" checkbox, and the existing warning for GitHub-hosted labels such as `ubuntu-latest`.
- When the SSH allowlist blocks your IP (the page already knows this), Add runner, Remove and Change runners are disabled with a tooltip that points to SSH access. Edit labels still works.
- The operation log shows the new kinds by their `summary`.

The component file is already 428 lines. The per-VM runner list and its forms go in a new `components/github/runner-vm-runners.tsx`.

## Errors

- Each runner is its own step in the operation log. When one fails, the ones before it stay, the operation ends as failed and names the runner. Running Change runners again fills the gap.
- A runner that is not online within 3 minutes fails with: "<name> did not come online. SSH in and read /home/<user>/runners/<name>/_diag."
- SSH failures keep the existing hint about the Virtual Machine Administrator Login role, plus a pointer to SSH access when the connection times out.
- A label change that GitHub rejects is shown inline on that runner; other runners in the same request still change.

## Testing

- vitest, pure functions: grouping (exact, suffix, longest match, orphans), next runner names, the scale plan (busy runners never removed, highest number first, limits), the add and remove script builders (quoting, paths limited to the two runner places), input validation, and parsing a snapshot with several runners.
- `npx tsc --noEmit` and `npm run lint`.
- Manual: load the VMs, Status and Jobs tabs against the dev account, read-only. No runners are added or removed on real VMs while testing; the first real add is yours.

## Docs

Update `CODEBASE.md` (runner page, fleet API rows, `lib/runner/` entries), then `graphify update .`.
