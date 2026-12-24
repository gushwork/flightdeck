import { mkdtempSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ log: "" as string | Error, asked: [] as string[], github: (() => ({ jobs: [] })) as (path: string) => unknown }));

vi.mock("./kube", () => ({
  kubeOrNull: async (_t: unknown, p: string) => {
    if (fake.log instanceof Error) throw fake.log;
    return p.endsWith("autoscalinglisteners") ? { items: [{ metadata: { name: "cron-listener", namespace: "arc" } }] } : { status: { phase: "Running" } };
  },
  kubeText: async (_t: unknown, p: string) => (fake.asked.push(p), fake.log),
}));
vi.mock("@/lib/github/client", () => ({
  getGithubToken: async () => "test-token",
  memoize: (_k: string, _ttl: number, fn: () => unknown) => fn(),
  githubFetch: async (p: string) => (fake.asked.push(p), fake.github(p)),
}));

const { getArcJobLog, getArcJobs } = await import("./jobs");
const target = { resourceGroup: "rg", cluster: "c" };
const line = (runner: string, minute: string) =>
  `time=2026-12-23T15:${minute}:00Z level=INFO msg="Updating job info for the runner" runnerName=${runner} ownerName=acme repoName=app workflowRef=acme/app/.github/workflows/a.yml@refs/heads/main workflowRunId=71 jobDisplayName=run requestId=0`;
const done = (runner: string) => ({ id: 9, name: "run", workflow_name: "A", runner_name: runner, run_attempt: 1, status: "completed", conclusion: "success", started_at: "2026-12-23T15:41:00Z", completed_at: "2026-12-23T15:42:00Z" });

describe("jobs that ran on AKS", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "arc-jobs-"));
    vi.stubEnv("FLIGHTDECK_CONFIG_DIR", dir);
    fake.asked.length = 0;
    fake.log = line("cron-1", "41");
    fake.github = () => ({ jobs: [done("cron-1")] });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true });
  });

  it("survives a listener restart and never asks GitHub twice about a finished job", async () => {
    await getArcJobs(target);
    fake.asked.length = 0;
    fake.log = "";
    expect((await getArcJobs(target)).jobs.map((j) => [j.id, j.result])).toEqual([["cron-1", "success"]]);
    expect(fake.asked).toEqual(["/api/v1/namespaces/arc/pods/cron-listener/log?sinceTime=2026-12-23T15:40:00.000Z"]);
    expect(statSync(path.join(dir, "runner-aks-jobs.json")).mode & 0o777).toBe(0o600);
  });
  it("shows saved jobs while the cluster cannot be reached", async () => {
    await getArcJobs(target);
    fake.log = new Error("cluster is off");
    expect(await getArcJobs(target)).toMatchObject({ jobs: [{ id: "cron-1" }], clusterError: "cluster is off", githubError: null });
  });
  it("asks again later when GitHub fails, instead of saving a wrong result", async () => {
    fake.github = () => {
      throw new Error("GitHub API error 502: bad gateway");
    };
    expect(await getArcJobs(target)).toMatchObject({ jobs: [{ result: "unknown", final: false }], githubError: "GitHub API error 502: bad gateway" });
    fake.github = () => ({ jobs: [done("cron-1")] });
    expect(await getArcJobs(target)).toMatchObject({ jobs: [{ result: "success", final: true }], githubError: null });
  });
  it("stops asking about a run GitHub no longer has", async () => {
    fake.github = () => {
      throw new Error("GitHub API error 404: Not Found");
    };
    expect(await getArcJobs(target)).toMatchObject({ jobs: [{ result: "unknown", final: true }], githubError: null });
  });
  it("keeps each cluster's jobs apart", async () => {
    await getArcJobs(target);
    fake.log = "";
    expect((await getArcJobs({ resourceGroup: "rg", cluster: "other" })).jobs).toEqual([]);
    expect(Object.keys(JSON.parse(readFileSync(path.join(dir, "runner-aks-jobs.json"), "utf8")))).toContain("rg/c");
  });
  it("reads the log only of a listed job, and keeps the GitHub token off the download address", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return url.startsWith("https://api.github.com") ? new Response(null, { status: 302, headers: { Location: "https://logs.example/1" } }) : new Response("2026-12-23T15:41:00Z hello\n");
    });
    await expect(getArcJobLog(target, "cron-1")).rejects.toThrow("no log for this job yet");
    await getArcJobs(target);
    expect(await getArcJobLog(target, "cron-1")).toEqual({ text: "hello", cut: false });
    expect(calls.map(([url]) => url)).toEqual(["https://api.github.com/repos/acme/app/actions/jobs/9/logs", "https://logs.example/1"]);
    expect(JSON.stringify(calls[1][1] ?? {})).not.toContain("test-token");
  });
});
