import { describe, expect, it } from "vitest";
import { LOG_LINES, MAX_JOBS, mergeJobs, parseListenerLog, readableLog, withResult, type GithubJob } from "./job-log";

const line = (runner: string, time: string, extra: Record<string, string> = {}) => {
  const f = { ownerName: "acme", repoName: "app", jobId: "b4f8", workflowRef: "acme/app/.github/workflows/nightly.yml@refs/heads/main", workflowRunId: "71", jobDisplayName: "watch", ...extra };
  return `time=${time} level=INFO source=scaler.go:203 msg="Updating job info for the runner" component=worker runnerName=${runner} ${Object.entries(f).map(([k, v]) => `${k}=${v}`).join(" ")} requestId=0`;
};
const AT = "2026-12-23T15:41:47.049Z";
const NOW = Date.parse("2026-12-23T15:43:00Z");
const [job] = parseListenerLog(line("cron-1", AT));
const github = (over: Partial<GithubJob> = {}): GithubJob => ({
  id: 9, name: "watch", workflow_name: "Nightly", runner_name: "cron-1", run_attempt: 1, status: "completed", conclusion: "success",
  started_at: "2026-12-23T15:41:48Z", completed_at: "2026-12-23T15:42:32Z", ...over,
});

describe("listener log", () => {
  it("reads a job from the line written when a runner takes it", () => {
    expect(job).toMatchObject({ id: "cron-1", name: "watch", repo: "acme/app", workflow: "nightly.yml", runId: "71", ref: "refs/heads/main", result: "running", startedAt: AT, final: false });
  });
  it("reads quoted names and skips every other line", () => {
    const text = [`time=${AT} level=INFO msg="Getting next message" lastMessageID=4`, line("cron-2", AT, { jobDisplayName: '"publish / \\"site\\" = 1"' }), "", "not a log line"].join("\n");
    expect(parseListenerLog(text).map((j) => j.name)).toEqual(['publish / "site" = 1']);
  });
  it("drops lines whose repository or run could not safely go in an address", () => {
    expect(parseListenerLog(line("a", AT, { repoName: "../../user" }))).toEqual([]);
    expect(parseListenerLog(line("a", AT, { workflowRunId: "7/../8" }))).toEqual([]);
    expect(parseListenerLog(line("a", "yesterday"))).toEqual([]);
  });
});

describe("history", () => {
  it("keeps results already found, adds new jobs, newest first", () => {
    const done = withResult(job, [github()], NOW);
    const seen = parseListenerLog([line("cron-1", AT), line("cron-2", "2026-12-23T15:50:00Z")].join("\n"));
    expect(mergeJobs([done], seen).map((j) => [j.id, j.result])).toEqual([["cron-2", "running"], ["cron-1", "success"]]);
  });
  it("forgets the oldest jobs past the limit", () => {
    const many = Array.from({ length: MAX_JOBS + 5 }, (_, i) => ({ ...job, id: `r${i}`, startedAt: new Date(NOW + i * 1000).toISOString() }));
    const kept = mergeJobs(many, []);
    expect(kept).toHaveLength(MAX_JOBS);
    expect(kept.at(-1)?.id).toBe("r5");
  });
});

describe("results", () => {
  it("takes the result, times and log number from the job on the same runner", () => {
    const listed = [github({ id: 8, runner_name: "other", conclusion: "failure" }), github()];
    expect(withResult(job, listed, NOW)).toMatchObject({ result: "success", workflow: "Nightly", durationSec: 44, logId: 9, final: true });
  });
  it.each([["failure", "failure"], ["timed_out", "failure"], ["cancelled", "cancelled"], ["neutral", "unknown"]])("shows %s as %s", (conclusion, result) => {
    expect(withResult(job, [github({ conclusion })], NOW).result).toBe(result);
  });
  it("keeps a job open while GitHub says it runs", () => {
    // Also after an earlier read of GitHub failed.
    const open = { ...job, result: "unknown" as const };
    expect(withResult(open, [github({ status: "in_progress", conclusion: null, completed_at: null })], NOW)).toMatchObject({ result: "running", final: false, logId: null });
  });
  it("waits for a job GitHub does not list yet, but not for ever", () => {
    expect(withResult(job, [], NOW)).toEqual(job);
    expect(withResult(job, [], NOW + 2 * 3600_000)).toMatchObject({ result: "unknown", final: true });
    expect(withResult(job, null, NOW)).toMatchObject({ result: "unknown", final: true });
  });
});

describe("log text", () => {
  it("removes timestamps, colours and group markers", () => {
    const raw = "\uFEFF2026-12-23T16:16:19.1871361Z ##[group]Run npm test\r\n2026-12-23T16:16:19.2Z \u001b[31mred\u001b[0m\n2026-12-23T16:16:19.3Z ##[endgroup]\n2026-12-23T16:16:20Z ##[error]Process completed with exit code 1.\n";
    expect(readableLog(raw)).toEqual({ text: "Run npm test\nred\nError: Process completed with exit code 1.", cut: false });
  });
  it("keeps the end of a long log", () => {
    const { text, cut } = readableLog(Array.from({ length: LOG_LINES + 1 }, (_, i) => `line ${i}`).join("\n"));
    expect(cut).toBe(true);
    expect(text.startsWith("line 1\n")).toBe(true);
  });
});
