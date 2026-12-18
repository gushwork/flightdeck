"use client";

import { useId, useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { ENFORCE_MFA_POLICY_NAME, isEnforced, type IamMfaUserStatus } from "@/lib/iam/mfa";
import {
  MFA_SIGN_IN_OPTIONS,
  actionFormatError,
  resourceMatters,
  sessionTokenCommand,
  simulateMfaPolicy,
  type MfaSignIn,
  type MfaSimResource,
  type MfaSimTone,
} from "@/lib/iam/mfa-simulate";

interface Props {
  partition?: string;
  /** Users already loaded on the page; lets the operator test as one of them. */
  users?: IamMfaUserStatus[];
}

const mono = "font-(family-name:--font-mono)";
const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--accent)/20";
const inputClass = `rounded-lg border border-(--border) bg-(--bg-field) px-3 py-1.5 text-xs text-(--text-primary) placeholder:text-(--text-faint) ${focusRing}`;
const chipButton = `rounded-lg border px-2.5 py-1 text-xs transition-colors ${focusRing}`;

const PANEL: Record<MfaSimTone, string> = {
  success: "border-(--success)/30 bg-(--success-muted)",
  accent: "border-(--accent)/30 bg-(--accent-muted)",
  warn: "border-(--warn)/30 bg-(--warn-muted)",
  danger: "border-(--danger)/30 bg-(--danger-muted)",
  muted: "border-(--border) bg-(--bg-hover)",
};

const PANEL_TEXT: Record<MfaSimTone, string> = {
  success: "text-(--success)",
  accent: "text-(--accent)",
  warn: "text-(--warn)",
  danger: "text-(--danger)",
  muted: "text-(--text-muted)",
};

const PRESETS: { label: string; action: string; resource?: MfaSimResource }[] = [
  { label: "Read an S3 object", action: "s3:GetObject" },
  { label: "Launch an EC2 instance", action: "ec2:RunInstances" },
  { label: "Change own password", action: "iam:ChangePassword", resource: "own-user" },
  { label: "Set up an MFA device", action: "iam:EnableMFADevice", resource: "own-user" },
  { label: "Get a session token", action: "sts:GetSessionToken" },
  { label: "Turn off MFA", action: "iam:DeactivateMFADevice", resource: "own-user" },
];

const RESOURCE_OPTIONS: { id: MfaSimResource; label: string }[] = [
  { id: "own-user", label: "Their own user" },
  { id: "other-user", label: "Another IAM user" },
  { id: "any", label: "Any other resource (e.g. an S3 object)" },
];

function Step({ label, value, detail, tone }: { label: string; value: string; detail?: string; tone: MfaSimTone }) {
  return (
    <div className={cn("vpc-pop min-w-0 flex-1 basis-32 rounded-xl border px-3 py-2", PANEL[tone])}>
      <p className={cn("text-[10px] font-semibold uppercase tracking-wide", PANEL_TEXT[tone])}>{label}</p>
      <p className={cn("mt-0.5 text-xs text-(--text-primary) wrap-anywhere", mono)}>{value}</p>
      {detail && <p className="mt-0.5 text-[11px] text-(--text-secondary)">{detail}</p>}
    </div>
  );
}

const Arrow = () => <div className="vpc-flow w-6 shrink-0 self-center" aria-hidden />;

/** Render `code` spans from backticks in a verdict sentence. */
function withCode(text: string) {
  return text.split("`").map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className={cn("wrap-anywhere font-normal", mono)}>
        {part}
      </code>
    ) : (
      part
    ),
  );
}

function defaultSignIn(u: IamMfaUserStatus): MfaSignIn | null {
  if (u.mfaDevices === null) return null;
  if (u.mfaDevices > 0) return "console-mfa";
  return u.consoleAccess === false && (u.activeAccessKeys ?? 0) > 0 ? "access-key" : "console-no-mfa";
}

function attachmentText(u: IamMfaUserStatus): string {
  if (u.enforcedDirect) return "Policy attached directly";
  const g = u.enforcedViaGroups;
  return `Policy attached via ${g.length === 1 ? `group ${g[0]}` : `groups ${g.join(", ")}`}`;
}

export function MfaTester({ partition = "aws", users = [] }: Props) {
  const id = useId();
  const [action, setAction] = useState("s3:GetObject");
  const [signIn, setSignIn] = useState<MfaSignIn>("access-key");
  const [resource, setResource] = useState<MfaSimResource>("own-user");
  const [otherPoliciesAllow, setOtherPoliciesAllow] = useState(true);
  const [userName, setUserName] = useState("");
  const [copied, setCopied] = useState(false);

  const picked = users.find((u) => u.userName === userName);
  const formatError = actionFormatError(action);
  const showResource = !formatError && resourceMatters(action, partition);
  const result = useMemo(
    () =>
      formatError
        ? null
        : simulateMfaPolicy({
            action,
            resource: showResource ? resource : "any",
            signIn,
            otherPoliciesAllow,
            partition,
            userName: picked?.userName,
          }),
    [formatError, action, showResource, resource, signIn, otherPoliciesAllow, partition, picked?.userName],
  );
  const command = sessionTokenCommand(partition);
  /** The session-token path: show it for MFA sessions, and for access keys when it is the fix. */
  const showCommand =
    signIn === "session-token-mfa" ||
    (signIn === "access-key" &&
      (result?.decision === "explicit-deny" || action.trim().toLowerCase() === "sts:getsessiontoken"));

  const pickUser = (name: string) => {
    setUserName(name);
    const u = users.find((x) => x.userName === name);
    const next = u && defaultSignIn(u);
    if (next) setSignIn(next);
  };

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard blocked (insecure context or permission); the command is visible to copy by hand.
    }
  };

  const otherPoliciesReason = !otherPoliciesAllow
    ? "Not counted: the box is unticked"
    : result?.decision === "explicit-deny"
      ? "Allow this action, but the Deny wins"
      : result?.allowedByOtherPolicies
        ? "Allow this action"
        : "Allow this action too";

  return (
    <details className="group mt-4 rounded-xl border border-(--border-hairline) bg-(--bg-elevated) shadow-sm">
      <summary
        className={cn(
          "flex cursor-pointer list-none items-center justify-between gap-3 rounded-xl px-4 py-3 [&::-webkit-details-marker]:hidden",
          focusRing,
        )}
      >
        <span>
          <span className="block text-sm font-semibold text-(--text-primary)">
            Try it: what can an enforced user do?
          </span>
          <span className="mt-0.5 block text-xs text-(--text-muted)">
            Pick an action and how the user signed in. See, step by step, whether {ENFORCE_MFA_POLICY_NAME} allows it.
          </span>
        </span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden
          className="shrink-0 text-(--text-muted) transition-transform group-open:rotate-180"
        >
          <path d="M4 6l4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </summary>

      <div className="space-y-4 border-t border-(--border-hairline) px-4 py-4">
        <div className="flex flex-wrap items-start gap-3">
          <label className="text-xs text-(--text-muted)">
            Action
            <input
              value={action}
              onChange={(e) => setAction(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={formatError !== null}
              aria-describedby={`${id}-action-hint`}
              className={cn(inputClass, mono, "mt-1 block w-56", formatError && "border-(--danger)/50")}
            />
            <span
              id={`${id}-action-hint`}
              className={cn("mt-1 block text-[11px]", formatError ? "text-(--danger)" : "text-(--text-faint)")}
            >
              {formatError ?? "Format: service:Action"}
            </span>
          </label>
          <div className="flex flex-1 flex-wrap gap-1.5 pt-5" role="group" aria-label="Example actions">
            {PRESETS.map((p) => {
              const active = action.trim().toLowerCase() === p.action.toLowerCase();
              return (
                <button
                  key={p.label}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setAction(p.action);
                    if (p.resource) setResource(p.resource);
                  }}
                  className={cn(
                    chipButton,
                    active
                      ? "border-(--accent)/40 bg-(--accent-muted) text-(--accent)"
                      : "border-(--border) bg-(--bg-surface) text-(--text-secondary) hover:border-(--accent)/50 hover:text-(--accent)",
                  )}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <fieldset>
            <legend className="text-xs text-(--text-muted)">How they signed in</legend>
            <div className="mt-1 flex flex-wrap gap-0.5 rounded-lg border border-(--border) bg-(--bg-field) p-0.5">
              {MFA_SIGN_IN_OPTIONS.map((o) => (
                <label
                  key={o.id}
                  className={cn(
                    "cursor-pointer rounded-lg px-2.5 py-1 text-xs font-medium transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-(--accent)/20",
                    signIn === o.id
                      ? "bg-(--accent-muted) text-(--accent)"
                      : "text-(--text-secondary) hover:bg-(--bg-hover)",
                  )}
                >
                  <input
                    type="radio"
                    name={`${id}-sign-in`}
                    value={o.id}
                    checked={signIn === o.id}
                    onChange={() => setSignIn(o.id)}
                    className="sr-only"
                  />
                  {o.label}
                </label>
              ))}
            </div>
          </fieldset>
          {showResource && (
            <label className="text-xs text-(--text-muted)">
              On resource
              <select
                value={resource}
                onChange={(e) => setResource(e.target.value as MfaSimResource)}
                className={cn(inputClass, "mt-1 block")}
              >
                {RESOURCE_OPTIONS.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          {users.length > 0 && (
            <label className="text-xs text-(--text-muted)">
              Test as
              <select
                value={picked ? userName : ""}
                onChange={(e) => pickUser(e.target.value)}
                className={cn(inputClass, "mt-1 block max-w-56")}
              >
                <option value="">Any enforced user</option>
                {users.map((u) => (
                  <option key={u.userName} value={u.userName}>
                    {u.userName}
                    {isEnforced(u) ? "" : " (not enforced)"}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <label className="flex w-fit items-center gap-2 text-xs text-(--text-secondary)">
          <input
            type="checkbox"
            checked={otherPoliciesAllow}
            onChange={(e) => setOtherPoliciesAllow(e.target.checked)}
            className={`h-4 w-4 rounded border-(--border) text-(--accent) ${focusRing}`}
          />
          Their other policies allow this action
        </label>

        {picked && (
          <p
            className={cn(
              "rounded-lg border px-3 py-2 text-xs",
              isEnforced(picked) ? PANEL.muted : PANEL.warn,
              isEnforced(picked) ? "text-(--text-secondary)" : "text-(--warn)",
            )}
          >
            {isEnforced(picked)
              ? `${attachmentText(picked)}. `
              : `This policy is not attached to ${picked.userName}, so it changes nothing for them. Below is what happens once it is. `}
            {picked.mfaDevices === null
              ? "Their MFA devices could not be read."
              : picked.mfaDevices > 0
                ? `They have ${picked.mfaDevices === 1 ? "an MFA device" : `${picked.mfaDevices} MFA devices`}.`
                : "They have no MFA device yet."}
          </p>
        )}

        {result && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-stretch gap-2">
              {result.steps.map((s, i) => (
                <div key={s.label} className="contents">
                  {i > 0 && <Arrow />}
                  <Step {...s} />
                </div>
              ))}
            </div>
            <p
              aria-live="polite"
              className={cn(
                "rounded-lg border px-3 py-2 text-xs font-medium leading-relaxed",
                PANEL[result.steps.at(-1)!.tone],
                PANEL_TEXT[result.steps.at(-1)!.tone],
              )}
            >
              {withCode(result.verdict)}
            </p>

            {showCommand && (
              <div className="rounded-lg border border-(--border-hairline) bg-(--bg-field) px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-(--text-secondary)">Get an MFA session from the CLI</p>
                  <button
                    type="button"
                    onClick={() => void copyCommand()}
                    className={cn(
                      chipButton,
                      "border-(--border) bg-(--bg-surface) font-medium text-(--text-secondary) hover:border-(--accent)/50 hover:text-(--accent)",
                    )}
                  >
                    {copied ? "Copied" : "Copy CLI command"}
                  </button>
                </div>
                <pre className={cn("mt-2 overflow-x-auto text-[11px] text-(--text-primary)", mono)}>{command}</pre>
                <p className="mt-1 text-[11px] text-(--text-muted)">
                  Replace the placeholders with the user&apos;s MFA device ARN and the code from their app. Then set
                  AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_SESSION_TOKEN from the output.
                </p>
              </div>
            )}

            <details>
              <summary className={cn("cursor-pointer rounded text-xs font-medium text-(--text-secondary) hover:text-(--accent)", focusRing)}>
                Every statement in {ENFORCE_MFA_POLICY_NAME}, in order
              </summary>
              <ul className="mt-2 space-y-1 text-[11px]">
                {result.statements.map((s) => {
                  const decides = s.sid === result.decidedBy;
                  return (
                    <li
                      key={s.sid}
                      className={cn(
                        "flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-lg px-2 py-1",
                        decides && (s.effect === "Deny" ? "bg-(--danger-muted) text-(--danger)" : "bg-(--success-muted) text-(--success)"),
                        !decides && !s.matched && "text-(--text-faint)",
                        !decides && s.matched && "text-(--text-secondary)",
                      )}
                    >
                      <span className="w-10 shrink-0 font-medium">{s.effect}</span>
                      <span className={cn("min-w-0 flex-1 wrap-anywhere", mono)}>{s.sid}</span>
                      <span className="text-right">{decides ? `Decides. ${s.reason}` : s.reason}</span>
                    </li>
                  );
                })}
                <li
                  className={cn(
                    "flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-lg border-t border-dashed border-(--border-hairline) px-2 py-1",
                    result.allowedByOtherPolicies
                      ? "bg-(--success-muted) text-(--success)"
                      : otherPoliciesAllow
                        ? "text-(--text-secondary)"
                        : "text-(--text-faint)",
                  )}
                >
                  <span className="w-10 shrink-0 font-medium">Allow</span>
                  <span className="min-w-0 flex-1">Their other policies</span>
                  <span className="text-right">
                    {result.allowedByOtherPolicies ? `Decides. ${otherPoliciesReason}` : otherPoliciesReason}
                  </span>
                </li>
              </ul>
              <p className="mt-2 text-[11px] text-(--text-faint)">
                Checked against an example ARN:{" "}
                <span className={cn("wrap-anywhere", mono)}>{result.resourceArn}</span>
              </p>
            </details>
          </div>
        )}
      </div>
    </details>
  );
}
