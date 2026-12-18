import { describe, expect, it } from "vitest";
import { parseWorkflowTriggers } from "./workflow-triggers";

describe("parseWorkflowTriggers", () => {
  it("reads a single event string", () => {
    expect(parseWorkflowTriggers("on: push\njobs: {}\n")).toEqual({ events: [{ event: "push" }] });
  });

  it("reads an array of events", () => {
    expect(parseWorkflowTriggers("on: [push, pull_request]\n")).toEqual({
      events: [{ event: "push" }, { event: "pull_request" }],
    });
  });

  it("reads a map with empty, object and filter values", () => {
    const yaml = `
name: CI
on:
  push:
    branches: [main, "releases/**"]
    tags: ["v*"]
    paths-ignore:
      - "docs/**"
  pull_request:
    branches-ignore: [wip]
    paths: ["src/**"]
    types: [opened, synchronize]
  workflow_dispatch:
  workflow_run:
    workflows: [Build]
    types: completed
  schedule:
    - cron: "0 3 * * *"
    - cron: "*/15 9-17 * * 1-5"
jobs: {}
`;
    expect(parseWorkflowTriggers(yaml)).toEqual({
      events: [
        { event: "push", branches: ["main", "releases/**"], tags: ["v*"], pathsIgnore: ["docs/**"] },
        { event: "pull_request", branchesIgnore: ["wip"], paths: ["src/**"], types: ["opened", "synchronize"] },
        { event: "workflow_dispatch" },
        { event: "workflow_run", workflows: ["Build"], types: ["completed"] },
        { event: "schedule", crons: ["0 3 * * *", "*/15 9-17 * * 1-5"] },
      ],
    });
  });

  it("keeps number-like patterns as written", () => {
    const t = parseWorkflowTriggers("on:\n  push:\n    tags: [v1.10, 1.10]\n");
    expect(t?.events[0].tags).toEqual(["v1.10", "1.10"]);
  });

  it("finds the on key under a YAML 1.1 directive", () => {
    expect(parseWorkflowTriggers("%YAML 1.1\n---\non: push\n")).toEqual({ events: [{ event: "push" }] });
  });

  it("returns null for invalid YAML or a missing on block, without throwing", () => {
    expect(parseWorkflowTriggers("on: [push\n")).toBeNull();
    expect(parseWorkflowTriggers("jobs: {}\n")).toBeNull();
    expect(parseWorkflowTriggers("")).toBeNull();
    expect(parseWorkflowTriggers("- just\n- a list\n")).toBeNull();
  });
});
