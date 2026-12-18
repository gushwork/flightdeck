/** Styles and small pieces shared by the runner VMs panel and each VM's runner list. */
import type { GhRunnerInfo } from "@/lib/runner/types";

export const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--accent)/20";
export const mono = "font-(family-name:--font-mono)";
export const inputClass = `w-full rounded-md border border-(--border) bg-(--bg-field) px-3 py-2 text-sm text-(--text-primary) outline-none transition-colors focus:border-(--accent) ${focusRing}`;
export const primaryButton = `rounded-lg bg-(--accent) px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;
export const secondaryButton = `rounded-lg border border-(--border) bg-(--bg-surface) px-3 py-1.5 text-xs font-medium text-(--text-secondary) transition-colors hover:bg-(--bg-hover) disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;
export const dangerButton = `rounded-lg border border-(--danger)/30 px-3 py-1.5 text-xs font-medium text-(--danger) transition-colors hover:bg-(--danger)/5 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;
export const dangerSolid = `rounded-lg bg-(--danger) px-3.5 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;

export function runnerStatus(runner: GhRunnerInfo | null): { label: string; color: string } {
  if (!runner) return { label: "Not registered", color: "var(--text-faint)" };
  if (runner.status === "offline") return { label: "Offline", color: "var(--danger)" };
  return runner.busy ? { label: "Busy", color: "var(--accent)" } : { label: "Idle", color: "var(--success)" };
}

export function Labels({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {labels.map((l) => (
        <span key={l} className={`rounded border border-(--border-hairline) px-1.5 py-px text-[11px] text-(--text-muted) ${mono}`}>
          {l}
        </span>
      ))}
    </span>
  );
}

export function HostedLabelWarning({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  const one = labels.length === 1;
  return (
    <p className="text-xs text-(--danger)">
      {labels.join(", ")} {one ? "is a GitHub-hosted label" : "are GitHub-hosted labels"}: jobs meant for GitHub&apos;s own
      machines can land on this runner. Remove {one ? "it" : "them"} unless you want that.
    </p>
  );
}
