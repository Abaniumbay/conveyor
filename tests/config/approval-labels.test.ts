import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../../src/config/load";
import { PLUGINS } from "../../src/plugins";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

/** A configuration with the given stage ids and `labels.approvalAliases`. */
async function load(stages: string[], approvalAliases?: Record<string, string>) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-approval-labels-"));
  directories.push(directory);
  await writeFile(path.join(directory, "config.yml"), JSON.stringify({
    settings: { database: `${directory}/db.sqlite`, logs: `${directory}/logs`, workspaces: `${directory}/ws`, artifacts: `${directory}/art` },
    labels: {
      stageTemplate: "conveyor:{stage}",
      states: { done: "conveyor:done", blocked: "conveyor:blocked" },
      metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      ...(approvalAliases ? { approvalAliases } : {}),
    },
    sources: { github: { type: "github" } },
    runners: { codex: { type: "codex" } },
    agents: { worker: { runner: "codex", instructions: "/tmp/worker.md", workspaceAccess: "workspace-write", network: true } },
    repositories: { repo: { source: "github", address: "owner/repo", folder: "/tmp/repo", pipeline: "main" } },
    pipelines: { main: { stages: stages.map((id) => ({ id, concurrency: 1, actions: [{ task: "agent.run", with: { agent: "worker" } }], "exit-gate": [{ task: "change.mergeable" }] })) } },
  }));
  return loadConfig(directory, null, { plugins: PLUGINS });
}
async function rejection(stages: string[], approvalAliases?: Record<string, string>): Promise<string> {
  try { await load(stages, approvalAliases); } catch (error) { return error instanceof Error ? error.message : String(error); }
  throw new Error("the configuration loaded");
}

const STAGES = ["implementation", "review", "merge"];

describe("a stage's approval label", () => {
  test("the default is <enrollment>:<stage>:approval-required, the alias when there is one", async () => {
    const config = await load(STAGES, { review: "conveyor:signoff" });
    expect(config.labels.approvals).toEqual({
      implementation: "conveyor:implementation:approval-required", review: "conveyor:signoff", merge: "conveyor:merge:approval-required",
    });
  });

  test("AC-35.1 a default label equal to another stage's workflow label fails, naming the stage and the setting", async () => {
    const message = await rejection(["gate", "gate:approval-required"]);
    expect(message).toContain("gate");
    expect(message).toContain("labels.approvalAliases");
  });

  test("AC-35.2 an alias for that stage resolves the clash", async () => {
    await load(["gate", "gate:approval-required"], { gate: "conveyor:gate-signoff" });
  });

  test("AC-36.1 a default label over 50 characters fails, naming the stage", async () => {
    const id = "s".repeat(51 - "conveyor::approval-required".length);
    expect(`conveyor:${id}:approval-required`).toHaveLength(51);
    expect(await rejection([id])).toContain(id);
  });

  test("AC-36.2 exactly 50 characters loads, and an alias fixes a longer one", async () => {
    const fifty = "s".repeat(50 - "conveyor::approval-required".length);
    await load([fifty]);
    const long = `${fifty}s`;
    await load([long], { [long]: "conveyor:short" });
  });
});

describe("labels.approvalAliases", () => {
  test("AC-41.1 an alias equal to a stage's workflow label fails, naming the alias", async () => {
    expect(await rejection(STAGES, { merge: "conveyor:review" })).toContain("conveyor:review");
  });

  test("AC-42.1 an alias equal to a state label fails, naming the alias", async () => {
    expect(await rejection(STAGES, { review: "conveyor:blocked" })).toContain("conveyor:blocked");
  });

  test("AC-42.2 an alias equal to a metadata label fails, naming the alias", async () => {
    expect(await rejection(STAGES, { review: "conveyor:paused" })).toContain("conveyor:paused");
  });

  test("AC-43.1 an alias equal to another stage's approval label fails, naming the alias", async () => {
    expect(await rejection(STAGES, { review: "conveyor:merge:approval-required" })).toContain("conveyor:merge:approval-required");
  });

  test("AC-43.2 two stages cannot share one alias", async () => {
    expect(await rejection(STAGES, { review: "conveyor:signoff", merge: "conveyor:signoff" })).toContain("conveyor:signoff");
  });

  test("AC-44.1 an alias outside the enrollment namespace fails, naming the alias", async () => {
    expect(await rejection(STAGES, { review: "signoff-review" })).toContain("signoff-review");
  });

  test("AC-44.2 the enrollment prefix needs its colon", async () => {
    expect(await rejection(STAGES, { review: "conveyorsignoff" })).toContain("conveyorsignoff");
  });

  test("AC-45.1 an alias over 50 characters fails, naming the alias", async () => {
    const alias = `conveyor:${"a".repeat(42)}`;
    expect(alias).toHaveLength(51);
    expect(await rejection(STAGES, { review: alias })).toContain(alias);
  });

  test("AC-45.2 a 50-character alias loads", async () => {
    const alias = `conveyor:${"a".repeat(41)}`;
    expect(alias).toHaveLength(50);
    expect((await load(STAGES, { review: alias })).labels.approvals.review).toBe(alias);
  });
});
