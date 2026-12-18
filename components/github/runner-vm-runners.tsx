"use client";

import { useState } from "react";
import { MAX_RUNNERS_PER_VM, hostedLabels, nextRunnerNames, parseLabels, planRunnerCount } from "@/lib/runner/fleet-plan";
import type { GhRunnerInfo, RunnerFleetAction, RunnerOperation, RunnerVm, SetLabelsResult } from "@/lib/runner/types";
import {
  HostedLabelWarning,
  Labels,
  dangerSolid,
  inputClass,
  mono,
  primaryButton,
  runnerStatus,
  secondaryButton,
} from "./runner-ui";

/** Sends a fleet action; resolves to the reply, or null when it failed (the panel shows the error). */
export type FleetAct = (
  body: RunnerFleetAction,
  key: string,
) => Promise<{ operation?: RunnerOperation; failed?: SetLabelsResult["failed"] } | null>;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const linkButton = "text-xs font-medium text-(--text-muted) transition-colors hover:text-(--accent) disabled:cursor-not-allowed disabled:opacity-50";

/** One line for the VM header: "3 runners · 1 busy · 1 offline". */
export function runnersSummary(runners: GhRunnerInfo[]): string {
  if (!runners.length) return "no runners";
  const busy = runners.filter((r) => r.status === "online" && r.busy).length;
  const offline = runners.filter((r) => r.status === "offline").length;
  return [plural(runners.length, "runner"), busy && `${busy} busy`, offline && `${offline} offline`].filter(Boolean).join(" · ");
}

function ChangePreview({ vm, count, taken }: { vm: RunnerVm; count: string; taken: string[] }) {
  if (count.trim() === "") return null;
  const plan = planRunnerCount(vm.name, vm.runners, Number(count));
  if (plan.kind === "error") return <p className="text-xs text-(--danger)">{plan.error}</p>;
  if (plan.kind === "none") return <p className="text-xs text-(--text-muted)">No change: {vm.name} already has {plural(vm.runners.length, "runner")}.</p>;
  const names = plan.kind === "add" ? nextRunnerNames(vm.name, plan.count, taken) : plan.runners.map((r) => r.name);
  return (
    <p className="text-xs text-(--text-secondary)">
      {plan.kind === "add" ? "Adds" : "Removes"} {plural(names.length, plan.kind === "add" ? "runner" : "idle runner")}:{" "}
      <span className={mono}>{names.join(", ")}</span>
      {plan.kind === "remove" && ". Each one is stopped and its folder, with its job history, is deleted from the VM."}
    </p>
  );
}

/** The runners on one VM: status, labels, remove, and adding or removing runners by count. */
export function VmRunners({
  vm,
  taken,
  canChange,
  locked,
  sshBlocked,
  pending,
  act,
}: {
  vm: RunnerVm;
  /** Every VM and runner name in the fleet, so new names never collide. */
  taken: string[];
  /** GitHub scope known and reachable. */
  canChange: boolean;
  /** An operation is running on this VM. */
  locked: boolean;
  /** Your IP cannot reach the runner VMs' SSH port. */
  sshBlocked: boolean;
  pending: string | null;
  act: FleetAct;
}) {
  const [change, setChange] = useState<{ count: string; labels: string } | null>(null);
  const [editing, setEditing] = useState<{ runnerId: number; labels: string; all: boolean } | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const [labelFailures, setLabelFailures] = useState<SetLabelsResult["failed"]>([]);

  const state = vm.powerState?.replace(/^VM /, "");
  // Adding and removing run scripts on the VM over SSH; labels only need GitHub.
  const sshReason = !canChange
    ? "GitHub scope unknown"
    : locked
      ? "An operation is already running on this VM"
      : vm.powerState && vm.powerState !== "VM running"
        ? `${vm.name} is ${state}`
        : !vm.publicIp
          ? `${vm.name} has no public IP`
          : sshBlocked
            ? "Your IP cannot reach SSH on the runner VMs. Allow it in SSH access."
            : null;
  const busyNow = pending !== null;
  const firstLabels = vm.runners[0]?.labels ?? [];

  const openChange = (count: number) => {
    setEditing(null);
    setRemoving(null);
    setChange({ count: String(count), labels: firstLabels.join(", ") });
  };

  const changeLabels = change ? parseLabels(change.labels) : [];
  const changePlan = change && change.count.trim() !== "" ? planRunnerCount(vm.name, vm.runners, Number(change.count)) : null;
  const editLabels = editing ? parseLabels(editing.labels) : [];

  const saveLabels = async () => {
    if (!editing) return;
    const ids = editing.all ? vm.runners.map((r) => r.id) : [editing.runnerId];
    const res = await act({ action: "set-labels", runnerIds: ids, labels: editLabels }, `labels:${vm.name}`);
    if (!res) return;
    setLabelFailures(res.failed ?? []);
    if (!res.failed?.length) setEditing(null);
  };

  return (
    <div className="mt-3 rounded-lg border border-(--border-hairline)">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--border-hairline) px-3 py-2">
        <span className="text-xs font-medium text-(--text-secondary)">
          Runners <span className={`text-(--text-faint) ${mono}`}>{vm.runners.length}</span>
        </span>
        <span className="flex gap-3">
          <button
            type="button"
            onClick={() => openChange(vm.runners.length + 1)}
            disabled={Boolean(sshReason) || busyNow || vm.runners.length >= MAX_RUNNERS_PER_VM}
            title={sshReason ?? (vm.runners.length >= MAX_RUNNERS_PER_VM ? `At most ${MAX_RUNNERS_PER_VM} per VM` : undefined)}
            className={linkButton}
          >
            Add runner
          </button>
          <button
            type="button"
            onClick={() => openChange(vm.runners.length)}
            disabled={Boolean(sshReason) || busyNow}
            title={sshReason ?? undefined}
            className={linkButton}
          >
            Change count
          </button>
        </span>
      </div>

      {vm.runners.length === 0 && <p className="px-3 py-3 text-xs text-(--text-muted)">No GitHub runner on this VM.</p>}
      <ul className="divide-y divide-(--border-hairline)">
        {vm.runners.map((r) => {
          const status = runnerStatus(r);
          const isEditing = editing?.runnerId === r.id;
          const failure = labelFailures.find((f) => f.runnerId === r.id);
          return (
            <li key={r.id} className="px-3 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: status.color }} aria-hidden />
                  <span className={`text-(--text-primary) ${mono}`}>{r.name}</span>
                  <span style={{ color: status.color }}>{status.label}</span>
                  {!isEditing && <Labels labels={r.labels} />}
                  {!isEditing && r.labels.length === 0 && <span className="text-(--text-faint)">no custom labels</span>}
                </span>
                {!isEditing && removing !== r.id && (
                  <span className="flex gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setChange(null);
                        setRemoving(null);
                        setLabelFailures([]);
                        setEditing({ runnerId: r.id, labels: r.labels.join(", "), all: false });
                      }}
                      disabled={busyNow || !canChange}
                      className={linkButton}
                    >
                      Edit labels
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setChange(null);
                        setEditing(null);
                        setRemoving(r.id);
                      }}
                      disabled={Boolean(sshReason) || busyNow || r.busy}
                      title={r.busy ? "Running a job. Wait for it to finish." : (sshReason ?? undefined)}
                      className={`${linkButton} hover:text-(--danger)`}
                    >
                      Remove
                    </button>
                  </span>
                )}
              </div>
              {failure && <p className="mt-1 text-xs text-(--danger)">GitHub refused the labels: {failure.error}</p>}

              {isEditing && editing && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveLabels();
                  }}
                  className="mt-2 space-y-2"
                >
                  <label className="block space-y-1.5 text-xs text-(--text-secondary)">
                    <span className="block">Custom labels (comma separated; GitHub adds self-hosted, Linux and X64)</span>
                    <input
                      value={editing.labels}
                      onChange={(e) => setEditing({ ...editing, labels: e.target.value })}
                      spellCheck={false}
                      autoComplete="off"
                      autoFocus
                      className={`${inputClass} ${mono}`}
                    />
                  </label>
                  {vm.runners.length > 1 && (
                    <label className="flex items-center gap-2 text-xs text-(--text-secondary)">
                      <input
                        type="checkbox"
                        checked={editing.all}
                        onChange={(e) => setEditing({ ...editing, all: e.target.checked })}
                        className="accent-(--accent)"
                      />
                      Apply to all {vm.runners.length} runners on {vm.name}
                    </label>
                  )}
                  <HostedLabelWarning labels={hostedLabels(editLabels)} />
                  <p className="text-[11px] text-(--text-muted)">
                    Changes the labels in GitHub right away. The runner keeps running; nothing on the VM changes.
                  </p>
                  <div className="flex gap-2">
                    <button type="submit" disabled={busyNow} className={primaryButton}>
                      {pending === `labels:${vm.name}` ? "Saving…" : "Save labels"}
                    </button>
                    <button type="button" onClick={() => setEditing(null)} disabled={busyNow} className={secondaryButton}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              {removing === r.id && (
                <div className="mt-2 space-y-2 rounded-lg border border-(--danger)/20 bg-(--danger)/5 p-3 text-xs">
                  <p className="text-(--text-secondary)">
                    Remove <span className={`font-medium text-(--text-primary) ${mono}`}>{r.name}</span>? Flightdeck stops it on{" "}
                    {vm.name}, deletes its folder with its job history, then removes it from GitHub. The VM keeps running.
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={busyNow}
                      onClick={() =>
                        void act({ action: "remove-runners", vm: vm.name, runnerIds: [r.id] }, `remove-runner:${r.id}`).then(
                          (res) => res && setRemoving(null),
                        )
                      }
                      className={dangerSolid}
                    >
                      {pending === `remove-runner:${r.id}` ? "Starting…" : "Remove runner"}
                    </button>
                    <button type="button" onClick={() => setRemoving(null)} className={secondaryButton}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>

      {change && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act(
              { action: "set-runner-count", vm: vm.name, count: Number(change.count), labels: changeLabels },
              `count:${vm.name}`,
            ).then((res) => res && setChange(null));
          }}
          className="space-y-3 border-t border-(--border-hairline) bg-(--bg-surface) p-3"
        >
          <div className="grid gap-3 sm:grid-cols-[8rem_1fr]">
            <label className="space-y-1.5 text-xs font-medium text-(--text-secondary)">
              <span className="block">Runners on this VM</span>
              <input
                type="number"
                min={0}
                max={MAX_RUNNERS_PER_VM}
                step={1}
                value={change.count}
                onChange={(e) => setChange({ ...change, count: e.target.value })}
                autoFocus
                className={`${inputClass} ${mono}`}
              />
            </label>
            {changePlan?.kind === "add" && (
              <label className="space-y-1.5 text-xs font-medium text-(--text-secondary)">
                <span className="block">Labels for the new runners (comma separated)</span>
                <input
                  value={change.labels}
                  onChange={(e) => setChange({ ...change, labels: e.target.value })}
                  spellCheck={false}
                  autoComplete="off"
                  className={`${inputClass} ${mono}`}
                />
              </label>
            )}
          </div>
          <ChangePreview vm={vm} count={change.count} taken={taken} />
          {changePlan?.kind === "add" && <HostedLabelWarning labels={hostedLabels(changeLabels)} />}
          <p className="text-[11px] text-(--text-muted)">
            Each runner takes one job at a time. All runners on {vm.name} share its
            {vm.capacity ? ` ${vm.capacity.vcpus} vCPU, ${vm.capacity.memoryGb} GB memory,` : " CPU, memory,"} disk and Docker,
            so jobs that bind fixed ports or container names can collide. New runners run under pm2, which restarts them if
            they crash and after a reboot. A VM without pm2 gets Node and pm2 installed first.
          </p>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={busyNow || !changePlan || changePlan.kind === "none" || changePlan.kind === "error"}
              className={changePlan?.kind === "remove" ? dangerSolid : primaryButton}
            >
              {pending === `count:${vm.name}` ? "Starting…" : changePlan?.kind === "remove" ? "Remove runners" : "Add runners"}
            </button>
            <button type="button" onClick={() => setChange(null)} disabled={busyNow} className={secondaryButton}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
