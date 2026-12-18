/**
 * Client-safe simulator for the FlightdeckEnforceMFA policy. Pure; no AWS calls.
 *
 * It evaluates the real document from `buildEnforceMfaPolicyDocument`, so it stays in
 * sync with what Flightdeck attaches. It models only what that policy uses:
 * Action / NotAction, Resource / NotResource with `${aws:username}`, Bool and
 * BoolIfExists on `aws:MultiFactorAuthPresent`, and the standard order: any matching
 * Deny wins, then any Allow (this policy or the user's other policies), else implicit deny.
 */

import { ENFORCE_MFA_POLICY_NAME, buildEnforceMfaPolicyDocument } from "./mfa";

export type MfaSignIn = "console-mfa" | "console-no-mfa" | "access-key" | "session-token-mfa";
export type MfaSimResource = "own-user" | "other-user" | "any";
export type MfaSimDecision = "allowed" | "explicit-deny" | "implicit-deny";
export type MfaSimTone = "success" | "accent" | "warn" | "danger" | "muted";

const MFA_KEY = "aws:MultiFactorAuthPresent";
const EXAMPLE_ACCOUNT = "123456789012";
const DEFAULT_USER = "alice";

export const MFA_SIGN_IN_OPTIONS: {
  id: MfaSignIn;
  label: string;
  /** Value of aws:MultiFactorAuthPresent on the request; null = the key is absent. */
  mfaKey: "true" | "false" | null;
}[] = [
  { id: "console-mfa", label: "Console + MFA", mfaKey: "true" },
  { id: "console-no-mfa", label: "Console, no MFA yet", mfaKey: "false" },
  { id: "access-key", label: "CLI access keys", mfaKey: null },
  { id: "session-token-mfa", label: "Session token with MFA", mfaKey: "true" },
];

/** Actions AWS answers without checking IAM policies (STS API reference: "No permissions are required"). */
const POLICY_FREE_ACTIONS: Record<string, string> = {
  "sts:getcalleridentity":
    "AWS answers sts:GetCallerIdentity without checking any policy, so even a Deny cannot block it.",
  "sts:getsessiontoken":
    "sts:GetSessionToken needs no IAM permission, and this policy exempts it on purpose.",
};

/** IAM actions whose resource is an MFA device (`…:mfa/<name>`), not a user. */
const MFA_DEVICE_ACTIONS = new Set(["iam:createvirtualmfadevice", "iam:deletevirtualmfadevice"]);

export interface MfaSimInput {
  action: string;
  resource: MfaSimResource;
  signIn: MfaSignIn;
  otherPoliciesAllow: boolean;
  partition?: string;
  /** The user making the request; fills `${aws:username}` and the ARNs. Defaults to "alice". */
  userName?: string;
}

export interface MfaSimStep {
  label: string;
  value: string;
  detail?: string;
  tone: MfaSimTone;
}

export interface MfaSimStatement {
  sid: string;
  effect: "Allow" | "Deny";
  matched: boolean;
  reason: string;
}

export interface MfaSimResult {
  decision: MfaSimDecision;
  /** Sid in FlightdeckEnforceMFA that decided the outcome, if one did. */
  decidedBy?: string;
  /** The Allow came from the user's other policies (`otherPoliciesAllow`). */
  allowedByOtherPolicies: boolean;
  /** ARN the request was checked against. */
  resourceArn: string;
  steps: MfaSimStep[];
  statements: MfaSimStatement[];
  verdict: string;
}

interface PolicyStatement {
  Sid: string;
  Effect: "Allow" | "Deny";
  Action?: string | string[];
  NotAction?: string | string[];
  Resource?: string | string[];
  NotResource?: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}

function policyStatements(partition: string): PolicyStatement[] {
  return buildEnforceMfaPolicyDocument(partition).Statement as PolicyStatement[];
}

const list = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** IAM-style wildcard match: `*` is any run of characters, `?` is one character. */
export function globMatch(pattern: string, value: string, ignoreCase = false): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`, ignoreCase ? "is" : "s").test(value);
}

/** Action names are case-insensitive in IAM. */
function actionInList(patterns: string[], action: string): boolean {
  return patterns.some((p) => globMatch(p, action, true));
}

function statementCoversAction(st: PolicyStatement, action: string): boolean {
  if (st.Action !== undefined) return actionInList(list(st.Action), action);
  if (st.NotAction !== undefined) return !actionInList(list(st.NotAction), action);
  return false;
}

function substitute(pattern: string, userName: string): string {
  return pattern.replace(/\$\{aws:username\}/gi, userName);
}

/** `Format: service:Action`. Returns an error message, or null when the action looks valid. */
export function actionFormatError(action: string): string | null {
  const a = action.trim();
  if (!a) return "Enter an action, for example s3:GetObject.";
  if (/[*?]/.test(a)) return "Enter one action. Wildcards belong in policies, not in requests.";
  if (!/^[a-z0-9-]+:[a-z0-9]+$/i.test(a)) return "Use the service:Action format, for example s3:GetObject.";
  return null;
}

/**
 * True when a statement that covers this action is scoped to specific resources, so the
 * resource choice can change the result. Otherwise every resource gives the same answer.
 */
export function resourceMatters(action: string, partition = "aws"): boolean {
  return policyStatements(partition).some(
    (st) => list(st.Resource).some((r) => r !== "*") && statementCoversAction(st, action.trim()),
  );
}

/** Placeholder-only CLI command that turns long-term keys plus an MFA code into an MFA session. */
export function sessionTokenCommand(partition = "aws"): string {
  return `aws sts get-session-token --serial-number arn:${partition}:iam::<account-id>:mfa/<device-name> --token-code <6-digit-code>`;
}

function resolveResourceArn(action: string, resource: MfaSimResource, userName: string, partition: string): string {
  if (resource === "any") return `arn:${partition}:s3:::example/key`;
  const name = resource === "own-user" ? userName : userName === "bob" ? "bob-2" : "bob";
  const type = MFA_DEVICE_ACTIONS.has(action.toLowerCase()) ? "mfa" : "user";
  return `arn:${partition}:iam::${EXAMPLE_ACCOUNT}:${type}/${name}`;
}

function describeKey(key: string, value: string | undefined): string {
  if (key.toLowerCase() === MFA_KEY.toLowerCase()) {
    if (value === undefined) return "no MFA key on the request";
    return value === "true" ? "request has MFA" : "request has no MFA";
  }
  return value === undefined ? `${key} is absent` : `${key} is ${value}`;
}

function evaluateCondition(
  condition: NonNullable<PolicyStatement["Condition"]>,
  context: Record<string, string | undefined>,
): { met: boolean; note: string } {
  const notes: string[] = [];
  for (const [operator, block] of Object.entries(condition)) {
    const ifExists = operator.endsWith("IfExists");
    const base = ifExists ? operator.slice(0, -"IfExists".length) : operator;
    if (base !== "Bool") return { met: false, note: `${operator} is not simulated` };
    for (const [key, expected] of Object.entries(block)) {
      const actual = context[key.toLowerCase()];
      if (actual === undefined) {
        if (!ifExists) return { met: false, note: describeKey(key, actual) };
        notes.push(`${describeKey(key, actual)}, and ${operator} counts a missing key as a match`);
        continue;
      }
      const values = list(expected).map((v) => v.toLowerCase());
      if (!values.includes(actual)) return { met: false, note: describeKey(key, actual) };
      notes.push(describeKey(key, actual));
    }
  }
  return { met: true, note: notes.join("; ") };
}

type FailedAt = "action" | "resource" | "condition" | null;

interface Evaluated extends MfaSimStatement {
  failedAt: FailedAt;
  ownUserOnly: boolean;
}

function evaluateStatement(
  st: PolicyStatement,
  action: string,
  resourceArn: string,
  userName: string,
  context: Record<string, string | undefined>,
): Evaluated {
  const base = {
    sid: st.Sid,
    effect: st.Effect,
    ownUserOnly: list(st.Resource).some((r) => r.includes("${aws:username}")),
  };
  const fail = (failedAt: FailedAt, reason: string): Evaluated => ({ ...base, matched: false, failedAt, reason });

  if (st.Action !== undefined && !actionInList(list(st.Action), action)) {
    return fail("action", "Action not in list");
  }
  if (st.NotAction !== undefined && actionInList(list(st.NotAction), action)) {
    return fail("action", "Action is exempt (in the NotAction list)");
  }
  const resources = list(st.Resource).map((r) => substitute(r, userName));
  if (st.Resource !== undefined && !resources.some((r) => globMatch(r, resourceArn))) {
    return fail("resource", `Resource not matched: only ${resources.join(", ")}`);
  }
  if (st.NotResource !== undefined && list(st.NotResource).some((r) => globMatch(substitute(r, userName), resourceArn))) {
    return fail("resource", "Resource is excluded (in the NotResource list)");
  }
  let note = "";
  if (st.Condition) {
    const c = evaluateCondition(st.Condition, context);
    if (!c.met) return fail("condition", `Condition not met: ${c.note}`);
    note = c.note;
  }
  const reason =
    st.Effect === "Deny"
      ? `Matches: ${note || "denies this request"}`
      : `Matches: allows this action${base.ownUserOnly ? " for their own IAM user" : ""}`;
  return { ...base, matched: true, failedAt: null, reason };
}

const RESOURCE_LABEL: Record<MfaSimResource, string> = {
  "own-user": "their own user",
  "other-user": "another IAM user",
  any: "any resource",
};

/** Walk FlightdeckEnforceMFA for one request and explain the outcome step by step. */
export function simulateMfaPolicy(input: MfaSimInput): MfaSimResult {
  const partition = input.partition ?? "aws";
  const userName = input.userName?.trim() || DEFAULT_USER;
  const action = input.action.trim();
  const signIn = MFA_SIGN_IN_OPTIONS.find((o) => o.id === input.signIn) ?? MFA_SIGN_IN_OPTIONS[0];
  const mfaKey = signIn.mfaKey ?? undefined;
  const context: Record<string, string | undefined> = { [MFA_KEY.toLowerCase()]: mfaKey };
  const resourceArn = resolveResourceArn(action, input.resource, userName, partition);

  const evaluated = policyStatements(partition).map((st) =>
    evaluateStatement(st, action, resourceArn, userName, context),
  );
  const deny = evaluated.find((e) => e.effect === "Deny" && e.matched);
  const allow = evaluated.find((e) => e.effect === "Allow" && e.matched);
  const policyFreeNote = POLICY_FREE_ACTIONS[action.toLowerCase()];

  let decision: MfaSimDecision;
  let decidedBy: string | undefined;
  let allowedByOtherPolicies = false;
  if (policyFreeNote) {
    decision = "allowed";
  } else if (deny) {
    decision = "explicit-deny";
    decidedBy = deny.sid;
  } else if (allow) {
    decision = "allowed";
    decidedBy = allow.sid;
  } else if (input.otherPoliciesAllow) {
    decision = "allowed";
    allowedByOtherPolicies = true;
  } else {
    decision = "implicit-deny";
  }

  const statements: MfaSimStatement[] = evaluated.map(({ sid, effect, matched, reason }) => ({
    sid,
    effect,
    matched,
    reason: !matched
      ? reason
      : policyFreeNote && effect === "Deny"
        ? "Matches, but AWS does not check policies for this call"
        : decision === "explicit-deny" && effect === "Allow"
          ? "Matches, but the Deny wins"
          : reason,
  }));

  // ─── Steps ─────────────────────────────────────────────────────────────────
  const firstDeny = evaluated.find((e) => e.effect === "Deny");
  const steps: MfaSimStep[] = [
    { label: "Request", value: action, detail: `on ${RESOURCE_LABEL[input.resource]}`, tone: "muted" },
    {
      label: "Signed in with",
      value: signIn.label,
      detail: mfaKey === undefined ? "No MFA key on the request" : `MFA key: ${mfaKey}`,
      tone: mfaKey === "true" ? "muted" : "warn",
    },
    deny
      ? {
          label: "Deny statements",
          value: deny.sid,
          detail: policyFreeNote ? "Ignored: AWS skips policy checks for this call" : deny.reason,
          tone: policyFreeNote ? "muted" : "danger",
        }
      : { label: "Deny statements", value: "None apply", detail: firstDeny?.reason, tone: "muted" },
    decision === "explicit-deny"
      ? { label: "Allow statements", value: "Not checked", detail: "A Deny always wins", tone: "muted" }
      : policyFreeNote
        ? { label: "Allow statements", value: "Not needed", detail: "No permission required", tone: "accent" }
        : allow
          ? { label: "Allow statements", value: allow.sid, detail: `In ${ENFORCE_MFA_POLICY_NAME}`, tone: "accent" }
          : allowedByOtherPolicies
            ? { label: "Allow statements", value: "Their other policies", detail: "Allow this action", tone: "accent" }
            : { label: "Allow statements", value: "None", detail: "Nothing allows this action", tone: "warn" },
    decision === "allowed"
      ? {
          label: "Decision",
          value: "Allowed",
          detail: decidedBy ? `by ${decidedBy}` : allowedByOtherPolicies ? "by their other policies" : "no permission needed",
          tone: "success",
        }
      : decision === "explicit-deny"
        ? { label: "Decision", value: "Explicit deny", detail: `by ${decidedBy}`, tone: "danger" }
        : { label: "Decision", value: "Implicit deny", detail: "Nothing allows it", tone: "warn" },
  ];

  // ─── Verdict ───────────────────────────────────────────────────────────────
  const hasMfa = mfaKey === "true";
  const cliHint = `Run \`${sessionTokenCommand(partition)}\` and use the temporary keys.`;
  let verdict: string;
  if (policyFreeNote) {
    verdict = `Allowed. ${policyFreeNote}`;
    if (action.toLowerCase() === "sts:getsessiontoken" && input.signIn === "access-key") {
      verdict += ` This is how a CLI user gets an MFA session. ${cliHint}`;
    } else if (action.toLowerCase() === "sts:getsessiontoken" && input.signIn === "session-token-mfa") {
      verdict += " Note: STS refuses this call from session-token credentials. Users call it with their long-term access keys.";
    }
  } else if (decision === "explicit-deny") {
    verdict =
      input.signIn === "access-key"
        ? `Blocked. Access keys never carry MFA, so the ${decidedBy} statement applies. ${cliHint}`
        : input.signIn === "console-no-mfa"
          ? `Blocked. The user signed in without MFA, so the ${decidedBy} statement denies ${action}. They need to set up an MFA device, then sign out and sign in again with it.`
          : `Blocked by the ${decidedBy} statement.`;
  } else if (decision === "allowed") {
    const by = decidedBy
      ? `${decidedBy} allows it${allow?.ownUserOnly ? " for their own IAM user" : ""}.`
      : "Their other policies grant the permission.";
    verdict = hasMfa
      ? `Allowed. The request has MFA, so the Deny does not apply. ${by}`
      : `Allowed, even without MFA. ${action} is on the exempt list, so the Deny does not apply. ${by}`;
  } else {
    const scoped = evaluated.find((e) => e.effect === "Allow" && e.failedAt === "resource" && e.ownUserOnly);
    verdict = scoped
      ? `Not allowed. ${scoped.sid} only lets users act on themselves, and no other policy allows this. AWS denies anything that is not allowed (implicit deny).`
      : `Not allowed, but not because of MFA. This policy does not block ${action}, and nothing allows it either. AWS denies anything that is not allowed (implicit deny).`;
  }

  return { decision, decidedBy, allowedByOtherPolicies, resourceArn, steps, statements, verdict };
}
