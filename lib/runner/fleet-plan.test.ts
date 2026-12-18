import { execFileSync } from "child_process";
import { describe, expect, it } from "vitest";
import {
  MAX_RUNNERS_PER_VM,
  addRunnerScript,
  bootstrapScript,
  createInputErrors,
  groupRunners,
  hostedLabels,
  labelErrors,
  nextRunnerName,
  nextRunnerNames,
  orphanRunners,
  parseLabels,
  parseRunnerRelease,
  planRunnerCount,
  registrationUrl,
  removeRunnerScript,
  runnerNumber,
  scopeError,
  scopeFromRunnerUrl,
  vmOfRunner,
} from "./fleet-plan";
import { REMOTE_SNAPSHOT_SCRIPT } from "./remote-script";
import type { GhRunnerInfo } from "./types";

const SHA = "a".repeat(64);

describe("GitHub scope", () => {
  it("derives the API scope from a runner registration URL", () => {
    expect(scopeFromRunnerUrl("https://github.com/enterprises/acme")).toBe("enterprises/acme");
    expect(scopeFromRunnerUrl("https://github.com/acme-org/")).toBe("orgs/acme-org");
    expect(scopeFromRunnerUrl("https://github.com/acme/app")).toBe("repos/acme/app");
    expect(scopeFromRunnerUrl("https://example.com/acme")).toBeNull();
    expect(scopeFromRunnerUrl(null)).toBeNull();
  });

  it("maps a scope back to the config.sh URL", () => {
    expect(registrationUrl("enterprises/acme")).toBe("https://github.com/enterprises/acme");
    expect(registrationUrl("orgs/acme")).toBe("https://github.com/acme");
    expect(registrationUrl("repos/acme/app")).toBe("https://github.com/acme/app");
  });

  it("validates saved scopes", () => {
    expect(scopeError("enterprises/acme")).toBeNull();
    expect(scopeError(undefined)).toBeNull();
    expect(scopeError("acme")).toMatch(/Scope/);
    expect(scopeError("orgs/acme/../x")).toMatch(/Scope/);
  });
});

describe("nextRunnerName", () => {
  it("increments the template's numeric suffix past every taken name", () => {
    expect(nextRunnerName("github-runner-001", ["github-runner-001"])).toBe("github-runner-002");
    expect(nextRunnerName("github-runner-001", ["github-runner-001", "github-runner-007"])).toBe("github-runner-008");
    expect(nextRunnerName("runner", ["runner"])).toBe("runner-2");
  });
});

describe("labels", () => {
  it("parses comma or space separated labels without duplicates", () => {
    expect(parseLabels(" dependabot, gpu  gpu,")).toEqual(["dependabot", "gpu"]);
  });

  it("flags labels that shadow GitHub-hosted runners", () => {
    expect(hostedLabels(["dependabot", "ubuntu-latest", "ubuntu-24.04", "windows-2022", "macos-14-arm64"])).toEqual([
      "ubuntu-latest",
      "ubuntu-24.04",
      "windows-2022",
      "macos-14-arm64",
    ]);
  });
});

describe("createInputErrors", () => {
  const ok = { name: "github-runner-002", size: "Standard_D4ads_v7", labels: ["dependabot"] };

  it("accepts a valid request", () => {
    expect(createInputErrors(ok, ["github-runner-001"])).toEqual([]);
  });

  it("rejects bad names, taken names, sizes and labels", () => {
    expect(createInputErrors({ ...ok, name: "Runner_2" }, [])).toHaveLength(1);
    expect(createInputErrors({ ...ok, name: "-x" }, [])).toHaveLength(1);
    expect(createInputErrors(ok, ["GitHub-Runner-002"])[0]).toMatch(/already exists/);
    expect(createInputErrors({ ...ok, size: "D4; rm -rf /" }, [])).toHaveLength(1);
    expect(createInputErrors({ ...ok, labels: ["ok", "bad label'"] }, [])[0]).toMatch(/bad label'/);
  });
});

describe("parseRunnerRelease", () => {
  const release = {
    tag_name: "v2.338.2",
    body: `notes <!-- BEGIN SHA linux-x64 -->${SHA}<!-- END SHA linux-x64 --> more`,
    assets: [{ name: "actions-runner-linux-x64-2.338.2.tar.gz", browser_download_url: "https://example/x64.tar.gz" }],
  };

  it("finds the tarball and its checksum", () => {
    expect(parseRunnerRelease(release, "x64")).toEqual({ version: "2.338.2", url: "https://example/x64.tar.gz", sha256: SHA });
  });

  it("fails loudly when the architecture is missing", () => {
    expect(() => parseRunnerRelease(release, "arm64")).toThrow(/linux-arm64/);
  });
});

describe("bootstrapScript", () => {
  const script = bootstrapScript({
    user: "azureuser",
    release: { version: "2.338.2", url: "https://example/x64.tar.gz", sha256: SHA },
    registrationUrl: "https://github.com/enterprises/acme",
    token: "TOKEN'WITH'QUOTES",
    name: "github-runner-002",
    labels: ["dependabot", "gpu"],
  });

  it("verifies the download, registers, and runs the runner under pm2", () => {
    expect(script.startsWith("#!/bin/bash\n")).toBe(true);
    expect(script).toContain(`echo '${SHA}  runner.tar.gz' | sha256sum -c -`);
    expect(script).toContain("--url 'https://github.com/enterprises/acme'");
    expect(script).toContain("--labels 'dependabot,gpu'");
    expect(script).toContain("apt-get install -y docker.io git jq curl unzip build-essential nodejs npm");
    expect(script).toContain(`sudo -u "$user" -H "$pm2" start "$dir/run.sh" --name 'github-runner-002'`);
    expect(script).toContain(`"$pm2" startup systemd -u "$user" --hp "$home"`);
    expect(script).not.toContain("svc.sh");
  });

  it("is valid bash", () => {
    expect(() => execFileSync("bash", ["-n"], { input: script })).not.toThrow();
  });

  it("single-quotes values so they cannot break out of the command", () => {
    expect(script).toContain(`--token 'TOKEN'\\''WITH'\\''QUOTES'`);
  });
});

describe("orphanRunners", () => {
  it("lists registrations whose VM is gone", () => {
    const runner = (name: string) => ({ id: 1, name, status: "offline" as const, busy: false, labels: [] });
    expect(orphanRunners([{ name: "github-runner-001" }], [runner("GitHub-Runner-001"), runner("old-runner")])).toEqual([
      runner("old-runner"),
    ]);
  });
});

const gh = (name: string, over: Partial<GhRunnerInfo> = {}): GhRunnerInfo => ({
  id: name.length,
  name,
  status: "online",
  busy: false,
  labels: [],
  ...over,
});

describe("runners per VM", () => {
  const vms = ["github-runner-001", "github-runner-001-x", "cron"];

  it("numbers a VM's runners: its own name is 1, <vm>-n is n", () => {
    expect(runnerNumber("github-runner-001", "github-runner-001")).toBe(1);
    expect(runnerNumber("github-runner-001", "GitHub-Runner-001-3")).toBe(3);
    expect(runnerNumber("github-runner-001", "github-runner-0011")).toBeNull();
    expect(runnerNumber("github-runner-001", "github-runner-001-x")).toBeNull();
  });

  it("puts a runner on the exact VM, else the longest VM name it extends", () => {
    expect(vmOfRunner("github-runner-001", vms)).toBe("github-runner-001");
    expect(vmOfRunner("github-runner-001-2", vms)).toBe("github-runner-001");
    expect(vmOfRunner("github-runner-001-x-2", vms)).toBe("github-runner-001-x");
    expect(vmOfRunner("cron-10", vms)).toBe("cron");
    expect(vmOfRunner("other", vms)).toBeNull();
    // An exact VM match wins over being "cron"'s second runner.
    expect(vmOfRunner("cron-2", [...vms, "cron-2"])).toBe("cron-2");
  });

  it("groups runners in number order and leaves the rest as orphans", () => {
    const runners = [gh("github-runner-001-10"), gh("github-runner-001-2"), gh("github-runner-001"), gh("old-box")];
    const { byVm, orphans } = groupRunners(vms.map((name) => ({ name })), runners);
    expect(byVm.get("github-runner-001")!.map((r) => r.name)).toEqual(["github-runner-001", "github-runner-001-2", "github-runner-001-10"]);
    expect(byVm.get("cron")).toEqual([]);
    expect(orphans.map((r) => r.name)).toEqual(["old-box"]);
    expect(orphanRunners([{ name: "github-runner-001" }], runners).map((r) => r.name)).toEqual(["old-box"]);
  });

  it("names new runners with the lowest free numbers, skipping any taken name", () => {
    expect(nextRunnerNames("vm", 2, ["vm"])).toEqual(["vm-2", "vm-3"]);
    expect(nextRunnerNames("vm", 2, ["vm", "VM-2", "vm-4"])).toEqual(["vm-3", "vm-5"]);
    expect(nextRunnerNames("vm", 0, [])).toEqual([]);
  });

  it("validates labels on their own", () => {
    expect(labelErrors(["ok", "also.ok_1"])).toEqual([]);
    expect(labelErrors(["no spaces"])[0]).toMatch(/no spaces/);
    expect(labelErrors(Array.from({ length: 21 }, (_, i) => `l${i}`))[0]).toMatch(/At most 20/);
  });
});

describe("planRunnerCount", () => {
  const runners = [
    gh("vm"),
    gh("vm-2", { busy: true }),
    gh("vm-3"),
    gh("vm-4", { status: "offline" }),
    gh("vm-5"),
  ];

  it("adds the difference", () => {
    expect(planRunnerCount("vm", runners, 8)).toEqual({ kind: "add", count: 3 });
    expect(planRunnerCount("vm", runners, 5)).toEqual({ kind: "none" });
  });

  it("removes offline runners first, then idle ones by highest number, never busy ones", () => {
    const plan = planRunnerCount("vm", runners, 2);
    expect(plan.kind === "remove" && plan.runners.map((r) => r.name)).toEqual(["vm-4", "vm-5", "vm-3"]);
    const all = planRunnerCount("vm", runners, 1);
    expect(all.kind === "remove" && all.runners.map((r) => r.name)).toEqual(["vm-4", "vm-5", "vm-3", "vm"]);
  });

  it("refuses when only busy runners are left to remove, or the count is out of range", () => {
    expect(planRunnerCount("vm", runners, 0)).toMatchObject({ kind: "error", error: expect.stringMatching(/1 busy runner/) });
    expect(planRunnerCount("vm", runners, MAX_RUNNERS_PER_VM + 1).kind).toBe("error");
    expect(planRunnerCount("vm", runners, 1.5).kind).toBe("error");
    expect(planRunnerCount("vm", runners, Number.NaN).kind).toBe("error");
  });
});

describe("addRunnerScript", () => {
  const script = addRunnerScript({
    user: "azureuser",
    name: "github-runner-001-2",
    release: { version: "2.338.2", url: "https://example/x64.tar.gz", sha256: SHA },
    arch: "x64",
    registrationUrl: "https://github.com/enterprises/acme",
    token: "TOK'EN",
    labels: ["dependabot"],
  });

  it("installs into ~/runners/<name> from a checked, cached tarball and runs it under pm2", () => {
    expect(script).toContain(`dir="$root/"'github-runner-001-2'`);
    expect(script).toContain(`tarball="$root/.cache/"'actions-runner-linux-x64-2.338.2.tar.gz'`);
    expect(script).toContain(`printf '%s  %s\\n' '${SHA}' "$tarball" | sha256sum -c --status`);
    expect(script).toContain(`--token 'TOK'\\''EN'`);
    expect(script).toContain("--labels 'dependabot'");
    expect(script).toContain(`"$pm2" start "$dir/run.sh" --name 'github-runner-001-2'`);
    expect(script).not.toContain("svc.sh");
  });

  it("parses the whole script before running it and is valid bash", () => {
    expect(script.trimEnd().endsWith("main </dev/null")).toBe(true);
    expect(() => execFileSync("bash", ["-n"], { input: script })).not.toThrow();
  });

  it("leaves out --labels when there are none", () => {
    expect(addRunnerScript({ ...{ user: "u", name: "n", release: { version: "1", url: "u", sha256: SHA }, arch: "x64", registrationUrl: "r", token: "t" }, labels: [] })).not.toContain("--labels");
  });
});

describe("removeRunnerScript", () => {
  const script = removeRunnerScript({ user: "azureuser", name: 'x"; import os #' });

  it("embeds values as JSON string literals and only deletes runner folders", () => {
    expect(script).toContain('NAME = "x\\"; import os #"');
    expect(script).toContain('USER = "azureuser"');
    expect(script).toContain("Refusing to delete");
    expect(script).toContain('done("busy", dir=d)');
  });

  it("is valid Python, like the snapshot script", () => {
    for (const source of [script, REMOTE_SNAPSHOT_SCRIPT]) {
      expect(() => execFileSync("python3", ["-c", "import ast,sys; ast.parse(sys.stdin.read())"], { input: source })).not.toThrow();
    }
  });
});
