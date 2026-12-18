import { describe, expect, it } from "vitest";
import { buildEnforceMfaPolicyDocument } from "./mfa";
import {
  actionFormatError,
  globMatch,
  resourceMatters,
  sessionTokenCommand,
  simulateMfaPolicy,
  type MfaSimInput,
} from "./mfa-simulate";

const sim = (over: Partial<MfaSimInput>) =>
  simulateMfaPolicy({
    action: "s3:GetObject",
    resource: "any",
    signIn: "console-mfa",
    otherPoliciesAllow: true,
    ...over,
  });

describe("simulateMfaPolicy: ordinary actions", () => {
  it("allows s3:GetObject with MFA when other policies allow it", () => {
    const r = sim({});
    expect(r.decision).toBe("allowed");
    expect(r.allowedByOtherPolicies).toBe(true);
    expect(r.decidedBy).toBeUndefined();
    expect(r.statements.find((s) => s.sid === "DenyAllExceptListedIfNoMFA")).toMatchObject({
      matched: false,
      reason: "Condition not met: request has MFA",
    });
  });

  it("is an implicit deny with MFA when nothing allows it", () => {
    const r = sim({ otherPoliciesAllow: false });
    expect(r.decision).toBe("implicit-deny");
    expect(r.decidedBy).toBeUndefined();
    expect(r.verdict).toMatch(/not because of MFA/);
  });

  it("explicitly denies s3:GetObject after a console sign-in without MFA", () => {
    const r = sim({ signIn: "console-no-mfa" });
    expect(r.decision).toBe("explicit-deny");
    expect(r.decidedBy).toBe("DenyAllExceptListedIfNoMFA");
    expect(r.verdict).toMatch(/signed in without MFA/);
  });

  it("explicitly denies access-key requests because the MFA key is absent (BoolIfExists)", () => {
    const r = sim({ signIn: "access-key" });
    expect(r.decision).toBe("explicit-deny");
    expect(r.decidedBy).toBe("DenyAllExceptListedIfNoMFA");
    expect(r.statements.find((s) => s.sid === "DenyAllExceptListedIfNoMFA")?.reason).toMatch(
      /no MFA key.*BoolIfExists counts a missing key as a match/,
    );
    expect(r.verdict).toContain("Access keys never carry MFA");
    expect(r.verdict).toContain("aws sts get-session-token");
  });

  it("allows session-token credentials made with MFA", () => {
    expect(sim({ signIn: "session-token-mfa", action: "ec2:RunInstances" }).decision).toBe("allowed");
  });

  it("reports a Deny-overridden Allow from other policies, and skips the Allow step", () => {
    const r = sim({ signIn: "access-key" });
    expect(r.steps.find((s) => s.label === "Allow statements")?.value).toBe("Not checked");
    expect(r.steps.at(-1)).toMatchObject({ value: "Explicit deny", tone: "danger" });
  });
});

describe("simulateMfaPolicy: self-service without MFA", () => {
  it("allows iam:ChangePassword on the user's own user via AllowManageOwnPassword", () => {
    for (const signIn of ["console-no-mfa", "access-key"] as const) {
      const r = sim({ action: "iam:ChangePassword", resource: "own-user", signIn, otherPoliciesAllow: false });
      expect(r.decision).toBe("allowed");
      expect(r.decidedBy).toBe("AllowManageOwnPassword");
      expect(r.statements.find((s) => s.sid === "DenyAllExceptListedIfNoMFA")?.reason).toBe(
        "Action is exempt (in the NotAction list)",
      );
    }
  });

  it("is an implicit deny for iam:ChangePassword on another user", () => {
    const r = sim({
      action: "iam:ChangePassword",
      resource: "other-user",
      signIn: "console-no-mfa",
      otherPoliciesAllow: false,
    });
    expect(r.decision).toBe("implicit-deny");
    expect(r.statements.find((s) => s.sid === "AllowManageOwnPassword")).toMatchObject({
      matched: false,
      reason: expect.stringMatching(/^Resource not matched: only arn:aws:iam::\*:user\/alice$/),
    });
    expect(r.verdict).toMatch(/AllowManageOwnPassword only lets users act on themselves/);
  });

  it("allows iam:EnableMFADevice without MFA", () => {
    const r = sim({ action: "iam:EnableMFADevice", resource: "own-user", signIn: "console-no-mfa", otherPoliciesAllow: false });
    expect(r.decision).toBe("allowed");
    expect(r.decidedBy).toBe("AllowManageOwnUserMFA");
  });

  it("allows iam:CreateVirtualMFADevice on an MFA device ARN", () => {
    const r = sim({ action: "iam:CreateVirtualMFADevice", resource: "own-user", signIn: "access-key", otherPoliciesAllow: false });
    expect(r.resourceArn).toBe("arn:aws:iam::123456789012:mfa/alice");
    expect(r.decidedBy).toBe("AllowManageOwnVirtualMFADevice");
  });

  it("explicitly denies iam:DeactivateMFADevice without MFA (it is not exempt)", () => {
    const r = sim({ action: "iam:DeactivateMFADevice", resource: "own-user", signIn: "console-no-mfa" });
    expect(r.decision).toBe("explicit-deny");
    expect(r.decidedBy).toBe("DenyAllExceptListedIfNoMFA");
    expect(r.statements.find((s) => s.sid === "AllowManageOwnUserMFA")?.reason).toBe("Matches, but the Deny wins");
  });

  it("allows iam:DeactivateMFADevice on their own user once they have MFA", () => {
    const r = sim({ action: "iam:DeactivateMFADevice", resource: "own-user", signIn: "console-mfa", otherPoliciesAllow: false });
    expect(r.decision).toBe("allowed");
    expect(r.decidedBy).toBe("AllowManageOwnUserMFA");
  });

  it("never denies sts:GetSessionToken with access keys, even without other policies", () => {
    for (const otherPoliciesAllow of [true, false]) {
      const r = sim({ action: "sts:GetSessionToken", signIn: "access-key", otherPoliciesAllow });
      expect(r.decision).not.toBe("explicit-deny");
      expect(r.decision).toBe("allowed");
      expect(r.verdict).toContain(sessionTokenCommand());
    }
  });

  it("treats sts:GetCallerIdentity as policy-free even though the Deny matches", () => {
    const r = sim({ action: "sts:GetCallerIdentity", signIn: "access-key", otherPoliciesAllow: false });
    expect(r.decision).toBe("allowed");
    expect(r.statements.find((s) => s.sid === "DenyAllExceptListedIfNoMFA")).toMatchObject({ matched: true });
  });
});

describe("matching rules", () => {
  it("matches actions case-insensitively", () => {
    const r = sim({ action: "IAM:changepassword", resource: "own-user", signIn: "console-no-mfa", otherPoliciesAllow: false });
    expect(r.decidedBy).toBe("AllowManageOwnPassword");
    expect(sim({ action: "S3:getobject", signIn: "access-key" }).decision).toBe("explicit-deny");
  });

  it("supports * and ? wildcards", () => {
    expect(globMatch("iam:*MFADevice", "iam:EnableMFADevice", true)).toBe(true);
    expect(globMatch("iam:*mfadevice", "iam:EnableMFADevice", true)).toBe(true);
    expect(globMatch("iam:*MFADevice", "iam:EnableMFADevices", true)).toBe(false);
    expect(globMatch("s3:Get?bject", "s3:GetObject")).toBe(true);
    expect(globMatch("s3:Get?bject", "s3:GetObjectAcl")).toBe(false);
    expect(globMatch("*", "anything:AtAll")).toBe(true);
    expect(globMatch("arn:aws:iam::*:user/alice", "arn:aws:iam::123456789012:user/alice")).toBe(true);
    expect(globMatch("arn:aws:iam::*:user/alice", "arn:aws:iam::123456789012:user/alice2")).toBe(false);
    // Regex characters in patterns are literal.
    expect(globMatch("a.b", "axb")).toBe(false);
  });

  it("resource ARNs stay case-sensitive", () => {
    expect(globMatch("arn:aws:iam::*:user/Alice", "arn:aws:iam::1:user/alice")).toBe(false);
  });

  it("substitutes ${aws:username} with the requesting user", () => {
    const r = sim({ action: "iam:ChangePassword", resource: "own-user", signIn: "console-no-mfa", userName: "bob" });
    expect(r.resourceArn).toBe("arn:aws:iam::123456789012:user/bob");
    expect(r.decidedBy).toBe("AllowManageOwnPassword");
    const other = sim({ action: "iam:ChangePassword", resource: "other-user", userName: "bob", otherPoliciesAllow: false });
    expect(other.resourceArn).not.toBe("arn:aws:iam::123456789012:user/bob");
    expect(other.decision).toBe("implicit-deny");
  });

  it("uses the partition from the real policy document", () => {
    const r = sim({ action: "iam:ChangePassword", resource: "own-user", partition: "aws-us-gov" });
    expect(r.resourceArn).toBe("arn:aws-us-gov:iam::123456789012:user/alice");
    expect(r.decidedBy).toBe("AllowManageOwnPassword");
    expect(sim({ resource: "any", partition: "aws-cn" }).resourceArn).toBe("arn:aws-cn:s3:::example/key");
  });

  it("lists every statement of the real document, in order", () => {
    const sids = buildEnforceMfaPolicyDocument().Statement.map((s) => s.Sid);
    expect(sim({}).statements.map((s) => s.sid)).toEqual(sids);
  });
});

describe("helpers", () => {
  it("knows when the resource choice matters", () => {
    expect(resourceMatters("iam:ChangePassword")).toBe(true);
    expect(resourceMatters("iam:deactivatemfadevice")).toBe(true);
    expect(resourceMatters("s3:GetObject")).toBe(false);
    expect(resourceMatters("iam:GetAccountPasswordPolicy")).toBe(false);
  });

  it("validates the service:Action format", () => {
    expect(actionFormatError("s3:GetObject")).toBeNull();
    expect(actionFormatError(" ec2:RunInstances ")).toBeNull();
    expect(actionFormatError("")).toMatch(/Enter an action/);
    expect(actionFormatError("GetObject")).toMatch(/service:Action/);
    expect(actionFormatError("s3:Get Object")).toMatch(/service:Action/);
    expect(actionFormatError("s3:*")).toMatch(/Wildcards/);
  });

  it("builds a placeholder-only session token command", () => {
    const cmd = sessionTokenCommand("aws");
    expect(cmd).toContain("--serial-number arn:aws:iam::<account-id>:mfa/<device-name>");
    expect(cmd).toContain("--token-code <6-digit-code>");
  });
});
