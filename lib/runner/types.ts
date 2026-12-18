/** Client-safe DTOs for the self-hosted GitHub Actions runner on the Azure VM. */

export type RunnerState = "busy" | "idle" | "offline";

export type RunnerJobResult =
  | "running"
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "unknown";

export interface RunnerJob {
  /** Runner plan id — unique per job execution. */
  id: string;
  name: string | null;
  repo: string | null;
  workflow: string | null;
  runId: string | null;
  runNumber: string | null;
  runAttempt: string | null;
  event: string | null;
  ref: string | null;
  sha: string | null;
  actor: string | null;
  result: RunnerJobResult;
  /** ISO-8601 UTC */
  startedAt: string | null;
  /** ISO-8601 UTC; null while running */
  completedAt: string | null;
  durationSec: number | null;
  /** Runner (and VM) the job ran on. */
  runner: string | null;
}

export interface RunnerHistoryStats {
  total: number;
  success: number;
  failure: number;
  last24h: number;
  avgDurationSec: number | null;
  /** Oldest job still present in the runner's _diag logs. */
  oldestAt: string | null;
}

/** What keeps a runner's listener running: a pm2 app or a systemd unit (from `svc.sh install`). */
export interface RunnerSupervisor {
  kind: "pm2" | "systemd";
  name: string | null;
  status: string | null;
  restarts: number | null;
}

/** One runner installed on the VM (`~/actions-runner` or `~/runners/<name>`). */
export interface RunnerOnVm {
  name: string | null;
  /** Folder on the VM. */
  dir: string;
  state: RunnerState;
  version: string | null;
  supervisor: RunnerSupervisor | null;
  listenerUptimeSec: number | null;
  currentJob: RunnerJob | null;
}

export interface RunnerSnapshot {
  collectedAt: string;
  /** Busy if any runner on the VM is busy, idle if any listener runs, else offline. */
  state: RunnerState;
  /** First runner found on the VM (the page header and the GitHub scope lookup use it). */
  runnerName: string | null;
  runnerUrl: string | null;
  runnerVersion: string | null;
  hostname: string | null;
  /** Supervisor of the first runner. */
  supervisor: RunnerSupervisor | null;
  listenerUptimeSec: number | null;
  /** Every runner installed on the VM. */
  runners: RunnerOnVm[];
  vm: {
    uptimeSec: number | null;
    load: number[];
    cpus: number | null;
    memTotal: number | null;
    memAvailable: number | null;
    diskTotal: number | null;
    diskFree: number | null;
  };
  /** First running job across all runners. */
  currentJob: RunnerJob | null;
  /** Every runner's history, newest first. */
  jobs: RunnerJob[];
  stats: RunnerHistoryStats;
}

export type RunnerHostSource = "settings" | "env" | null;
export type RunnerUserSource = "settings" | "env" | "default";

/** An NSG rule as the runner page shows it. */
export interface RunnerSshRule {
  nsg: string;
  resourceGroup: string;
  name: string;
  priority: number;
  access: string;
  sources: string[];
}

/** Who can reach the runner VM's SSH port, from its network security group(s). */
export interface RunnerSshAccess {
  checkedAt: string;
  host: string;
  vm: { name: string; resourceGroup: string } | null;
  /** Any internet address can reach port 22. */
  openToInternet: boolean;
  /** Public IPv4 of the machine running Flightdeck; null when the lookup failed (see `myIpError`). */
  myIp: string | null;
  myIpError?: string;
  myIpAllowed: boolean;
  /** NSG / rule that blocks your IP, when it is blocked. */
  blockedBy: string | null;
  /** The port-22 rule Flightdeck edits; null when the NSG has none yet (one is created on first allow). */
  rule: RunnerSshRule | null;
  /** Specific addresses on that rule that may connect. */
  allowed: string[];
  /**
   * VMs the managed rule covers (the configured VM first, then every other VM whose NIC shares the NSG),
   * each with the command to open a shell yourself. Flightdeck never runs it.
   */
  connect: { vm: string; command: string }[];
  /** Subnets that NSG is attached to: it also covers every VM in them. */
  subnets: string[];
  /** Account the runner runs under (for `sudo -iu` after you log in). */
  runnerUser: string;
}

export type RunnerSshAction = { action: "allow-my-ip" } | { action: "remove"; source: string } | { action: "close" };

/** A self-hosted runner registration on GitHub. */
export interface GhRunnerInfo {
  id: number;
  name: string;
  status: "online" | "offline";
  busy: boolean;
  /** Labels you set (GitHub's automatic self-hosted/OS/arch labels left out). */
  labels: string[];
}

/** An Azure VM in the runner resource group, joined to its GitHub runner by name. */
export interface RunnerVm {
  id: string;
  name: string;
  location: string;
  zone: string | null;
  size: string;
  /** e.g. "VM running", "VM deallocated"; null when Azure did not report it. */
  powerState: string | null;
  publicIp: string | null;
  createdAt: string | null;
  createdByFlightdeck: boolean;
  /** The VM the rest of this page reads (Settings → Runner VM host). */
  isConfigured: boolean;
  /**
   * GitHub runners on this VM, by name: the VM's own name first, then `<vm>-2`, `<vm>-3`…
   * (see `groupRunners` in fleet-plan.ts).
   */
  runners: GhRunnerInfo[];
  /** From the VM size; null when Azure did not say. */
  capacity: { vcpus: number; memoryGb: number } | null;
}

export type RunnerOperationKind = "create" | "kill" | "add-runners" | "remove-runners";

/** A background change on the Flightdeck server: create or kill a VM, add or remove runners on one. */
export interface RunnerOperation {
  id: string;
  kind: RunnerOperationKind;
  vm: string;
  /** One line for the activity log, e.g. "Add 2 runners to github-runner-001". */
  summary: string;
  status: "running" | "succeeded" | "failed";
  startedAt: string;
  finishedAt: string | null;
  steps: { at: string; text: string }[];
  error: string | null;
}

export interface RunnerFleet {
  resourceGroup: string;
  /** GitHub API scope runners register to (enterprises/x, orgs/x or repos/o/r); null when unknown. */
  scope: string | null;
  /** Why GitHub runner data is missing (no scope, API error). */
  githubError: string | null;
  /** New VMs copy this one. */
  template: {
    name: string;
    size: string;
    location: string;
    zone: string | null;
    image: string;
    diskGb: number | null;
    /** NSG new VMs share with the template (one SSH allowlist for all); null = the subnet's NSG governs. */
    sshNsg: string | null;
  };
  vms: RunnerVm[];
  /** GitHub registrations with no matching VM. */
  orphans: GhRunnerInfo[];
  defaults: CreateRunnerVmInput;
  operations: RunnerOperation[];
}

export interface CreateRunnerVmInput {
  name: string;
  size: string;
  labels: string[];
}

export type RunnerFleetAction =
  | { action: "create"; input: CreateRunnerVmInput }
  | { action: "kill"; vm: string; confirm: string }
  | { action: "remove-registration"; runnerId: number }
  | { action: "add-runners"; vm: string; count: number; labels: string[] }
  | { action: "remove-runners"; vm: string; runnerIds: number[] }
  | { action: "set-runner-count"; vm: string; count: number; labels: string[] }
  | { action: "set-labels"; runnerIds: number[]; labels: string[] };

/** Reply to `set-labels`: runners GitHub refused, with its message. The rest changed. */
export interface SetLabelsResult {
  failed: { runnerId: number; name: string; error: string }[];
}

/** Settings-page view of the runner VM connection. */
export interface RunnerConfigView {
  /** Overrides saved from Settings; empty string when none. */
  saved: { host: string; user: string; scope: string };
  effective: {
    host: string | null;
    hostSource: RunnerHostSource;
    user: string;
    userSource: RunnerUserSource;
    scope: string | null;
  };
}
