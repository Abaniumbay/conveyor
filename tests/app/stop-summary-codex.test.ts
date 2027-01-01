import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { codexHarness } from "../../src/plugins/codex/harness";
import { existsSync } from "node:fs";
import { fakeEngines, IMAGE, mountsOf } from "../support/fake-container-engine";
import { dashboardViews } from "../support/dashboard";
import { renderDashboard } from "../support/render-dashboard";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { until as waitUntil } from "../support/wait";

const directories: string[] = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const TRUST_MESSAGE = "Not inside a trusted directory and --skip-git-repo-check was not specified.";
const STDERR_MESSAGE = "Codex stub: the model is unavailable for this account.";

// What the engine does in place of the container: the shell that answers the harness's run.
const WRITE_RESULT = `out=""; previous=""
for argument in "$@"; do [ "$previous" = "-o" ] && out="$argument"; previous="$argument"; done
echo '{"version":1,"outcome":"success","status":"done","summary":"ok","reason":null,"metrics":{},"artifacts":[]}' > "$out"
echo '{"type":"thread.started","thread_id":"t-1"}'`;
const FAIL = `echo ${JSON.stringify(STDERR_MESSAGE)} >&2; status=1`;
const TRUST_CHECKING = `case " $* " in *" --skip-git-repo-check "*) ${WRITE_RESULT} ;; *) echo ${JSON.stringify(TRUST_MESSAGE)} >&2; status=1 ;; esac`;
const ALWAYS_FAILING = FAIL;
/** Fails once the test writes `release` beside the engine. */
const FAILING_AFTER_RELEASE = (directory: string) => `until [ -f "${directory}/release" ]; do sleep 0.05; done\n${FAIL}`;

const MULTI_LINE_REASON = "CI failed: test `runs the string` fails\nsecond line of the log\nthird line";

async function fixture(behaviour: string | ((directory: string) => string), reason = "CI failed") {
  const root = await shortTemporaryDirectory("conveyor-ssc-", { socketPath: "artifacts/00000000-0000-0000-0000-000000000000/net/control.sock", visibleInSandbox: true });
  directories.push(root);
  const instructions = path.join(root, "operator.md");
  await writeFile(instructions, "Operator instructions.");
  // The harness runs in a container: were it started on this host, it would leave this behind.
  const artifacts = path.join(root, "artifacts");
  const marker = path.join(root, "ran-on-host");
  const executable = path.join(root, "fake-codex");
  await writeFile(executable, `#!/bin/sh\ntouch "${marker}"\n`);
  await chmod(executable, 0o755);
  const fake = await fakeEngines(cleanups);
  // The service's own MCP endpoint is live: the run network only forwards to a socket that exists.
  await mkdir(artifacts, { recursive: true });
  const listener = Bun.listen({ unix: mcpSocketPath(artifacts), socket: { data() {}, open() {}, close() {} } });
  cleanups.push(() => listener.stop(true));
  await fake.behave(typeof behaviour === "string" ? behaviour : behaviour(fake.dir));
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const config = {
    hash: "config-hash", root,
    settings: { containerRuntime: { engine: "podman" }, image: { reference: IMAGE }, database: path.join(root, "conveyor.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "worktrees"), artifacts, interruptGraceMs: 100, labelPrefix: "conveyor", retention: { runHistoryMs: null, artifactsMs: null } },
    web: { listen: "127.0.0.1:4300", steering: { agent: "operator", workspace: root } },
    runners: { codex: { type: "codex", command: executable, sandbox: "workspace-write", automaticApprovals: true } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" } },
    agents: { operator: { runner: "codex", model: "model", effort: "high", instructions, workspaceAccess: "read-only", tasks: ["operator.getBoard", "operator.findItem", "operator.getItemHistory", "operator.retryItem", "operator.moveBacklogItem", "operator.retryStoppedItem", "operator.answerItemQuestion", "operator.reportStoppedItemOutcome", "operator.recordStopExplanation"] } },
    pipelines: { default: { stages: [{ id: "implementation", actions: [], exitGate: [], concurrency: 1 }] } },
    repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
    sources: { github: { type: "github" } }, checks: {}, ci: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
  for (const [id, number] of [["item", 1], ["other", 2]] as const) {
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: id, body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection(id, { stage: "implementation", state: "blocked", warning: "CI failed" });
  }
  const service = new ConveyorService(config, store, {} as never, { harnesses: { codex: codexHarness } });
  function stop(id: string, issueId = "item") {
    store.beginStageTransition({
      id, issueId, fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null,
      detail: { reason, requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: issueId, body: "" } },
    });
    store.completeStageTransition(id);
  }
  /** One entry per Codex invocation, across every run: the engine's arguments and the folder the harness was given. */
  async function invocations(): Promise<Array<{ args: string[]; cwd: string }>> {
    return (await fake.runs()).map((argv) => ({ args: argv, cwd: mountsOf(argv).find((mount) => mount.target === "/workspace")!.source }));
  }
  async function finish() {
    await store.events().settled();
    await service.waitForStopSummaryRuns();
  }
  const failures = () => store.listRunsByKind("steering", 100).flatMap((run) => store.listRunEvents(run.id)).filter((event) => event.type === "operator.stopSummaryFailed");
  return { root, artifacts, store, service, stop, invocations, finish, failures, fake, marker };
}

function snapshot(f: Awaited<ReturnType<typeof fixture>>) {
  const issue = f.store.getIssue("item")!;
  return {
    stage: issue.projectedStage, state: issue.projectedState, labels: issue.labels, warning: issue.warning, stopId: f.store.currentStopId("item"),
    conversation: f.store.listConversationMessages("item").length, mutation: f.store.getLatestSourceMutationByKeyPrefix(""),
  };
}

describe("stop-summary run on the Codex harness, in a container", () => {
  test("starts Codex with --skip-git-repo-check in the run's own non-Git scratch folder", async () => {
    const f = await fixture(TRUST_CHECKING);
    f.stop("stop-1");
    await f.finish();
    const calls = await f.invocations();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain("--skip-git-repo-check");
    expect(path.basename(calls[0]!.cwd)).toBe("scratch");
    expect(path.dirname(path.dirname(calls[0]!.cwd))).toBe(f.artifacts);
    expect(await Bun.file(path.join(calls[0]!.cwd, ".git")).exists()).toBe(false);
    expect(calls[0]!.args).toContain(IMAGE);
    expect(await f.fake.bwrap()).toBe("");
    expect(existsSync(f.marker)).toBe(false);
    const events = f.failures();
    expect(events.every((event) => !String((event.payload as { reason: string }).reason).includes("Not inside a trusted directory"))).toBe(true);
    expect(events.map((event) => (event.payload as { reason: string }).reason)).toEqual(["The run finished without recording an explanation for the stop."]);
    await f.service.close();
  });

  test("a Codex process that exits non-zero yields one failed event with Codex's message, shown in the item's Activity", async () => {
    const f = await fixture(ALWAYS_FAILING);
    f.stop("stop-1");
    await f.finish();
    const events = f.failures();
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ issueId: "item", stopId: "stop-1", kind: "failed", reason: expect.stringContaining("the model is unavailable for this account.") });
    expect(f.store.stopExplanations().get("item", f.store.currentStopId("item") ?? "")).toBeNull();
    const runs = f.store.listRunsByKind("steering", 100);
    expect(runs).toHaveLength(1);
    expect(f.store.getRun(runs[0]!.id)!.result).toMatchObject({ reason: expect.stringContaining("the model is unavailable for this account.") });

    const activity = dashboardViews(f.service).issueActivity("item")!;
    expect(activity.runs).toHaveLength(1);
    expect(activity.runs[0]).toMatchObject({ id: runs[0]!.id, kind: "steering", status: "failed", result: { reason: expect.stringContaining(STDERR_MESSAGE.slice(-30)) } });
    expect(activity.runs[0]!.finishedAt).not.toBeNull();
    expect(activity.runs[0]!.events.some((event) => event.type === "operator.stopSummaryFailed" && String((event.payload as { reason: string }).reason).includes("unavailable"))).toBe(true);
    expect(dashboardViews(f.service).issueActivity("other")!.runs).toEqual([]);
    await f.service.close();
  });

  test("the failure is never retried for the stop, and a later stop gets its own run", async () => {
    const f = await fixture(ALWAYS_FAILING);
    f.stop("stop-1");
    await f.finish();
    await f.finish();
    expect(await f.invocations()).toHaveLength(1);
    expect(f.store.listRunsByKind("steering", 100)).toHaveLength(1);
    expect(f.failures()).toHaveLength(1);

    f.stop("stop-2");
    await f.finish();
    expect(await f.invocations()).toHaveLength(2);
    const events = f.failures().map((event) => event.payload as { stopId: string; kind: string; reason: string });
    expect(events.map((event) => event.stopId).sort()).toEqual(["stop-1", "stop-2"]);
    expect(events.every((event) => event.kind === "failed" && event.reason.includes("unavailable"))).toBe(true);
    await f.service.close();
  });

  test("while Codex runs the Activity shows the run as running, then as failed", async () => {
    const f = await fixture(FAILING_AFTER_RELEASE);
    f.stop("stop-1");
    await f.store.events().settled();
    // The engine logs a run's arguments one at a time: wait for the whole of them, not for the first.
    await waitUntil(async () => (await f.fake.runs()).some((argv) => mountsOf(argv).some((mount) => mount.target === "/workspace")));
    const during = dashboardViews(f.service).issueActivity("item")!;
    expect(during.runs).toHaveLength(1);
    expect(during.runs[0]).toMatchObject({ kind: "steering", status: "running" });
    await writeFile(path.join(f.fake.dir, "release"), "");
    await f.service.waitForStopSummaryRuns();
    const after = dashboardViews(f.service).issueActivity("item")!;
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]).toMatchObject({ id: during.runs[0]!.id, status: "failed", result: { reason: expect.stringContaining("unavailable") } });
    await f.service.close();
  });

  test("a failed run leaves the stop and its headline untouched", async () => {
    const f = await fixture(ALWAYS_FAILING, MULTI_LINE_REASON);
    f.stop("stop-1");
    const before = snapshot(f);
    await f.finish();
    // The failed run is reported, so the status comment on the issue is written again; nothing else moves.
    const { mutation: _before, ...held } = before;
    const { mutation: after, ...now } = snapshot(f);
    expect(now).toEqual(held);
    expect(after?.operation ?? "comment.status.upsert").toBe("comment.status.upsert");
    expect(f.store.listStageTransitions("item").at(-1)!.reason).toBe(MULTI_LINE_REASON);

    const model = dashboardViews(f.service).dashboard("csrf", { view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: "item", repositoryIds: [], q: "", state: null, recentTypes: [], recentCursor: null });
    const fallback = model.selectedIssue!.stopExplanation!;
    expect(fallback.whatHappened).toBe("The item is blocked and cannot go on until something it needs is put right.");
    expect(fallback.options.map((option) => option.kind)).toEqual(["retry-now", "pause"]);
    const html = renderDashboard(model);
    const start = html.lastIndexOf("<section", html.indexOf("data-blocking-reason"));
    const box = html.slice(start, html.indexOf("</section>", start));
    expect(box).toContain(fallback.whatHappened);
    expect(box).not.toContain("unavailable for this account");
    expect(box).not.toContain("second line of the log");

    const card = dashboardViews(f.service).dashboard("csrf").needsYou.find((candidate) => candidate.id === "item")!;
    expect(card).toMatchObject({ reason: MULTI_LINE_REASON, stopExplanation: { whatHappened: fallback.whatHappened } });
    await f.service.close();
  });
});
