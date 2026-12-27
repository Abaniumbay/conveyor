import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import type { Harness } from "../../src/harness/types";
import { claudeCodeHarness } from "../../src/plugins/claude-code/harness";
import { codexProfile } from "../../src/plugins/codex/profile";
import { dashboardViews } from "../support/dashboard";
import { renderDashboard } from "../support/render-dashboard";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const USAGE = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 1 } as const;
/** A harness of the given runner type that cannot run the Operator (no `steer`), standing for Pi. */
const withoutSteer: Harness = { id: "pi", capabilities: { sessionResume: false } as Harness["capabilities"], profile: { ...codexProfile, name: "Pi" }, run: async () => { throw new Error("not an agent turn"); } };

async function fixture(options: { runner?: { type: string; command: string } | null; harness?: Harness | null; steering?: (() => Promise<never>) | undefined }) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-operator-dashboard-"));
  directories.push(root);
  const instructions = path.join(root, "operator.md");
  await writeFile(instructions, "Operator instructions.");
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const runner = options.runner === undefined ? { type: "claude-code", command: "claude" } : options.runner;
  const config = {
    hash: "config-hash", root,
    settings: { workspaces: path.join(root, "worktrees"), artifacts: path.join(root, "artifacts"), interruptGraceMs: 100, labelPrefix: "conveyor", retention: { runHistoryMs: null, artifactsMs: null } },
    web: { listen: "127.0.0.1:4300", ...(runner ? { steering: { agent: "operator", workspace: root } } : {}) },
    runners: runner ? { main: runner } : {},
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" } },
    agents: runner ? { operator: { runner: "main", instructions, workspaceAccess: "read-only", tasks: ["operator.getBoard"] } } : {},
    pipelines: {}, repositories: {}, sources: {}, checks: {}, ci: {},
  } as unknown as ConveyorConfig;
  const harnesses = options.harness === null ? {} : { [runner?.type ?? "claude-code"]: options.harness ?? claudeCodeHarness };
  const service = new ConveyorService(config, store, {} as never, { harnesses, ...(options.steering ? { steering: options.steering } : {}) });
  const html = (): string => renderDashboard(dashboardViews(service).dashboard("csrf", { view: "agent", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null, repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null }));
  const panel = (): string => html().replace(/^[\s\S]*?<section class="agent-panel"/, '<section class="agent-panel"').replace(/<\/section>[\s\S]*$/, "</section>");
  const button = (): string => /<button[^>]*>Send to operator<\/button>/.exec(panel())![0];
  return { root, store, service, panel, button, model: () => dashboardViews(service).steeringView(null) };
}

describe("the Operator panel when the runner cannot run the Operator", () => {
  test("AC-20.1: says the Operator cannot work and why, naming the runner type, instead of Connected to operator", async () => {
    const f = await fixture({ runner: { type: "pi", command: "pi" }, harness: withoutSteer });
    expect(f.model().problem).toContain("cannot");
    expect(f.model().problem).toContain("runner type pi");
    const panel = f.panel();
    expect(panel).toContain("The Operator cannot work.");
    expect(panel).toContain("runner type pi");
    expect(panel).not.toContain("Connected to operator");
    await f.service.close();
  });

  test("AC-20.2: Claude Code and Codex still show Connected to operator, and no Operator shows no operator is configured", async () => {
    const claude = await fixture({});
    expect(claude.model().problem ?? null).toBeNull();
    expect(claude.panel()).toContain("Connected to operator");
    expect(claude.panel()).not.toContain("cannot work");
    await claude.service.close();
    const codex = await fixture({ runner: { type: "codex", command: "codex" }, harness: { ...withoutSteer, id: "codex", profile: codexProfile, steer: async () => { throw new Error("unused"); } } });
    expect(codex.panel()).toContain("Connected to operator");
    await codex.service.close();
    const none = await fixture({ runner: null });
    expect(none.panel()).toContain("No operator is configured.");
    expect(none.panel()).not.toContain("cannot work");
    await none.service.close();
  });

  test("AC-21.1: the Send to operator button is disabled, and enabled for a capable runner", async () => {
    const broken = await fixture({ runner: { type: "pi", command: "pi" }, harness: withoutSteer });
    expect(broken.button()).toContain("disabled");
    await broken.service.close();
    const capable = await fixture({});
    expect(capable.button()).not.toContain("disabled");
    await capable.service.close();
  });

  test("AC-21.2: the server refuses a request and creates no run", async () => {
    const f = await fixture({ runner: { type: "pi", command: "pi" }, harness: withoutSteer });
    await expect(f.service.startSteering("Check")).rejects.toThrow("must use a runner whose harness can run the Operator");
    expect(f.store.listRunsByKind("steering", 10)).toEqual([]);
    await f.service.close();
  });
});

describe("the Operator panel after a failed run", () => {
  function run(f: Awaited<ReturnType<typeof fixture>>, id: string, kind: "chat" | "scheduled" | "recovery" | "stopSummary", status: "failed" | "succeeded" | "interrupted" | "running", reason = "Claude stub: model unavailable") {
    f.store.createRun({ id, issueId: null, stageId: "steering", attempt: 1, kind: "steering", status: "running", configHash: "config-hash", startedAt: new Date(Date.now() + f.store.listRunsByKind("steering", 100).length * 1000).toISOString() });
    f.store.appendRunEvent(id, kind === "chat" ? "user" : `operator.${kind}`, kind === "chat" ? { text: "hello" } : {});
    if (status !== "running") f.store.finishRun(id, { status, exitCode: status === "succeeded" ? 0 : 1, result: status === "succeeded" ? { summary: "fine" } : { reason }, sessionId: null, usage: USAGE });
  }

  test("AC-22.1: the panel header shows that the latest run failed with its reason, for every kind of run", async () => {
    const f = await fixture({ steering: async () => { throw new Error("Claude stub: the chat request failed"); } });
    const id = await f.service.startSteering("Check the board");
    await f.service.waitForSteeringRun(id);
    expect(f.model().latestFailure).toBe("Claude stub: the chat request failed");
    const chat = f.panel();
    expect(chat).toContain("The latest Operator run failed:");
    expect(chat).toContain("Claude stub: the chat request failed");
    // Near the header, before the conversation.
    expect(chat.indexOf("The latest Operator run failed:")).toBeLessThan(chat.indexOf('id="steering-events"'));
    for (const kind of ["scheduled", "recovery", "stopSummary"] as const) {
      run(f, `failed-${kind}`, kind, "failed", `Claude stub: ${kind} could not run`);
      expect(f.model().latestFailure).toBe(`Claude stub: ${kind} could not run`);
      expect(f.panel()).toContain(`Claude stub: ${kind} could not run`);
    }
    await f.service.close();
  });

  test("AC-22.2: a failure shows only while it is the latest run: a later success, a running run or an interruption clears it", async () => {
    const f = await fixture({});
    run(f, "one", "scheduled", "failed");
    expect(f.panel()).toContain("The latest Operator run failed:");
    run(f, "two", "scheduled", "running");
    expect(f.panel()).not.toContain("The latest Operator run failed:");
    f.store.finishRun("two", { status: "succeeded", exitCode: 0, result: { summary: "ok" }, sessionId: null, usage: USAGE });
    expect(f.panel()).not.toContain("The latest Operator run failed:");
    run(f, "three", "scheduled", "interrupted", "interrupted");
    expect(f.model().latestFailure).toBeNull();
    expect(f.panel()).not.toContain("The latest Operator run failed:");
    await f.service.close();
  });
});
