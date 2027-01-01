// The Operator and stop-explanation runs start in a container on the coordinator (#1211), through the real boundary: the
// real service's steering path, the real Claude Code harness, the real local launch and run network, over a fake container
// engine. Only the `claude` executable (which would touch a marker on the host if anything ran it there) and the engine
// are fakes. No Bubblewrap is reachable: the PATH holds only the fake engines and a `bwrap` stub that logs.

import { existsSync } from "node:fs";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { Steering } from "../../src/app/steering";
import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { systemClock } from "../../src/app/clock";
import { resolveFilesystemPath } from "../../src/core/paths";
import { ConveyorStore } from "../../src/db/store";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { claudeCodeHarness } from "../../src/plugins/claude-code/harness";
import { fakeEngines, forwardsOf, IMAGE, mountsOf, variableArguments } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { until } from "../support/wait";

setDefaultTimeout(60_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const REAL_TOKEN = "real-login-access-token-1211";
const STOP = "stop-1";
const REPORT = JSON.stringify({
  type: "result", session_id: "s1", is_error: false, result: "the report", usage: {},
  structured_output: { version: 1, outcome: "success", status: "done", summary: "in a container", reason: null, metrics: {}, artifacts: [] },
});
/** The socket of the longest path a run makes under the artifacts root. */
const RUN_PATH = "state/artifacts/00000000-0000-0000-0000-000000000000/net/control.sock";

interface Options {
  access?: "read-only" | "confined" | "workspace-write";
  /** Leaves the root `settings.containerRuntime` out. */
  runtime?: boolean;
}

async function fixture(options: Options = {}) {
  const fake = await fakeEngines(cleanups, { result: REPORT });
  const root = await shortTemporaryDirectory("conveyor-oc-", { socketPath: RUN_PATH, visibleInSandbox: true });
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const artifacts = path.join(root, "state/artifacts");
  const workspace = path.join(root, "ws");
  const login = path.join(root, "login");
  const configuration = path.join(root, "config");
  const foreign = path.join(artifacts, "other-run");
  for (const directory of [artifacts, workspace, login, configuration, foreign, path.join(root, "bin"), path.join(root, "state/logs")]) await mkdir(directory, { recursive: true });
  await writeFile(path.join(login, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: REAL_TOKEN, refreshToken: "refresh-1211", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max" } }), { mode: 0o600 });
  await writeFile(path.join(configuration, "conveyor.yaml"), "settings: {}\n");
  await writeFile(path.join(foreign, "sentinel.txt"), "another run's artifact\n");
  await writeFile(path.join(workspace, "sentinel.txt"), "sentinel\n");
  const instructions = path.join(root, "operator.md");
  await writeFile(instructions, "Operator instructions.");
  // Were the harness ever started on the host, it would leave this behind.
  const marker = path.join(root, "ran-on-host");
  const executable = path.join(root, "bin", "claude");
  await writeFile(executable, `#!/bin/sh\ntouch "${marker}"\n`);
  await chmod(executable, 0o755);
  // The service's own MCP endpoint is live: the run network only forwards to a socket that exists.
  const listener = Bun.listen({ unix: mcpSocketPath(artifacts), socket: { data() {}, open() {}, close() {} } });
  cleanups.push(() => listener.stop(true));
  const store = await ConveyorStore.open(path.join(root, "state/conveyor.sqlite"));
  const config = {
    hash: "config-hash", root: configuration,
    settings: {
      database: path.join(root, "state/conveyor.sqlite"), logs: path.join(root, "state/logs"), workspaces: path.join(root, "state/worktrees"), artifacts,
      interruptGraceMs: 200, labelPrefix: "conveyor", retention: { runHistoryMs: null, artifactsMs: null },
      ...(options.runtime === false ? {} : { containerRuntime: { engine: "docker" } }),
      image: { reference: IMAGE },
    },
    web: { listen: "127.0.0.1:4300", steering: { agent: "operator", workspace, periodic: { intervalMs: 60_000 } } },
    runners: { claude: { type: "claude-code", command: executable, configDir: login } },
    labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" } },
    agents: { operator: { runner: "claude", model: "model", effort: "high", instructions, workspaceAccess: options.access ?? "read-only", network: true, tasks: ["operator.getBoard", "operator.findItem", "operator.getItemHistory", "operator.retryStoppedItem", "operator.reportStoppedItemOutcome", "operator.recordStopExplanation"] } },
    pipelines: { default: { stages: [{ id: "implementation", actions: [], exitGate: [], concurrency: 1 }] } },
    // The repository switches its own loopback MCP route off: the Operator's route must not depend on it.
    repositories: { repo: { source: "github", address: "owner/repo", folder: workspace, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [], agentEgress: { allowLoopbackMcp: false, httpsHosts: [] } } },
    sources: { github: { type: "github" } }, checks: {}, ci: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: workspace, configHash: config.hash });
  const github = {
    async listIssues() { return []; }, async getIssue() { throw new Error("none"); }, async listSubIssues() { return []; }, async listDependencies() { return []; },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async collaboratorPermission() { return "write" as const; }, async repositoryVisibility() { return "private" as const; },
    async replaceConveyorLabels() {}, async hasCommentWithMarker() { return false; }, async addComment() {}, async upsertStatusComment() { return "c"; },
  };
  // No worker backend and no execution backend: the service is given neither.
  const service = new ConveyorService(config, store, github as never, { harnesses: { "claude-code": claudeCodeHarness } });
  cleanups.push(async () => { await service.close(); });

  const seed = () => {
    store.upsertIssue({ id: "item", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "Add search", body: "", sourceState: "open", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.setIssueProjection("item", { stage: "implementation", state: "blocked", warning: "CI failed" });
  };
  const stop = () => {
    store.beginStageTransition({
      id: STOP, issueId: "item", fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null,
      detail: { reason: "CI failed: the string tests", requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: "item", body: "" } },
    });
    store.completeStageTransition(STOP);
  };
  const chat = async () => {
    const runId = await service.startSteering("Tidy the board");
    await service.waitForSteeringRun(runId);
    return runId;
  };
  const stopped = async () => {
    seed();
    stop();
    await store.events().settled();
    await service.waitForStopSummaryRuns();
  };
  const stopFailures = () => store.listRunsByKind("steering", 100).flatMap((run) => store.listRunEvents(run.id)).filter((event) => event.type === "operator.stopSummaryFailed").map((event) => event.payload as { reason: string });
  return { fake, root, artifacts, workspace, login, configuration, foreign, executable, marker, store, service, config, seed, stop, chat, stopped, stopFailures, mcpSocket: mcpSocketPath(artifacts) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const real = (value: string) => resolveFilesystemPath(value);
const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);

describe("the Operator and stop-explanation runs start in a container", () => {
  test("Operator and stop-explanation runs start their harness in a container", async () => {
    const f = await fixture();
    await f.service.reconcileAll();
    f.seed();

    const chat = await f.chat();
    const scheduledId = await f.service.runScheduledOperatorCheck();
    expect(scheduledId).not.toBeNull();
    await f.service.waitForSteeringRun(scheduledId!);

    // A recovery run: the same launch, asked for by the recovery of a stopped item.
    const steering = new Steering({
      clock: systemClock, config: f.config, store: f.store as never, source: { getIssue: async () => { throw new Error("none"); } } as never,
      harnesses: { "claude-code": claudeCodeHarness }, runSteering: undefined, stopSummaryTimeoutMs: 60_000,
      lease: async (runId) => {
        const directory = path.join(f.artifacts, runId);
        await mkdir(directory, { recursive: true });
        const context = path.join(directory, "mcp-context.json");
        await writeFile(context, "{}");
        return { configuration: { command: process.execPath, args: ["__mcp", "--context", context] }, close: () => undefined };
      },
      lastReconciledAt: () => null, reconcileErrors: () => new Map(), onboardingErrors: () => new Map(), shuttingDown: () => false, draining: () => false,
      manualGateViews: () => [], loadDeliveryState: async () => ({}), retry: async () => ({ status: "queued", stageId: "implementation" }),
      scheduledRetry: async () => ({ status: "queued", stageId: "implementation" }), answerQuestion: async () => undefined,
      reorderBacklog: () => undefined, moveBacklogIssue: () => undefined, itemFields: (issueId) => ({ item: issueId }),
    });
    await steering.runRecovery({ runId: "recovery-run", issueId: "item", stopId: STOP, agentId: "operator", prompt: "Recover it", tools: ["operator.getBoard"], deadline: Date.now() + 60_000 });

    await f.stopped();

    const runs = await f.fake.runs();
    // One harness run per launch (the chat, the scheduled check, the recovery and the stop explanation) and one holder each.
    expect(runs).toHaveLength(4);
    expect(await f.fake.holders()).toHaveLength(4);
    for (const argv of runs) {
      expect(argv).toContain("--rm");
      expect(argv).toContain(IMAGE);
      expect(argv[argv.indexOf(IMAGE) + 1]).toBe(f.executable);
    }
    expect(await f.fake.bwrap()).toBe("");
    expect(existsSync(f.marker)).toBe(false);
    for (const id of [chat, scheduledId!, "recovery-run"]) expect(f.store.getRun(id)).toMatchObject({ status: "succeeded" });
    expect(f.store.listRunsByKind("steering", 100).some((run) => run.status === "running")).toBe(false);
  });

  test("the container of an Operator or stop-explanation run mounts only the run's own folder and tools", async () => {
    const checkout = real(path.resolve(import.meta.dir, "../.."));
    const checkoutMounts = existsSync(path.join(checkout, "node_modules")) ? ["src", "package.json", "node_modules"].map((entry) => path.join(checkout, entry)) : [];
    for (const access of ["read-only", "workspace-write", "confined", "stop"] as const) {
      const f = await fixture({ access: access === "stop" ? "read-only" : access });
      if (access === "stop") await f.stopped();
      else await f.chat();
      const [argv] = await f.fake.runs();
      const mounts = mountsOf(argv!);
      const runId = f.store.listRunsByKind("steering", 10)[0]!.id;
      const own = path.join(f.artifacts, runId);
      const mcp = (await f.fake.mcpConfig())?.mcpServers.conveyor;
      const context = real(mcp!.args[mcp!.args.indexOf("--context") + 1]!);
      const folder = mounts.find((mount) => mount.target === "/workspace")!;
      const confined = access === "confined" || access === "stop";
      // The folder is the steering workspace, or the run's own scratch for a confined run and a stop explanation; read-only unless the access writes.
      if (!confined) expect(folder).toEqual({ source: real(f.workspace), target: "/workspace", readOnly: access !== "workspace-write" });
      else expect(folder.source.startsWith(`${real(own)}/`) || folder.source.startsWith("/tmp/conveyor-run-") || /conveyor-run-/.test(folder.source)).toBe(true);
      // Its sandbox is read-only, so is the folder, as it is in Bubblewrap.
      if (confined) expect(folder.readOnly).toBe(true);
      const home = mounts.find((mount) => mount.source === real(path.join(own, "home")));
      expect(home).toMatchObject({ readOnly: false });
      const expected = [
        folder, home!,
        ...mounts.filter((mount) => /conveyor-run-/.test(mount.target) && mount !== folder),
        { source: real(f.executable), target: real(f.executable), readOnly: true },
        { source: real(mcp!.command), target: real(mcp!.command), readOnly: true },
        { source: context, target: context, readOnly: true },
        ...mounts.filter((mount) => mount.source.endsWith("/net/shell-prefix")),
        ...checkoutMounts.map((entry) => ({ source: entry, target: entry, readOnly: true })),
      ];
      const sort = <T extends { target: string }>(list: T[]) => [...list].sort((left, right) => left.target.localeCompare(right.target));
      expect(sort(mounts)).toEqual(sort([...new Map(expected.map((mount) => [mount.target, mount])).values()]));
      expect(inside(context, real(own))).toBe(true);
      // Nothing of the service's state: no mount is, or holds, the database, the configuration folder, the login, the artifacts root, another run's folder or an engine socket.
      const forbidden = [path.join(f.root, "state/conveyor.sqlite"), f.configuration, f.login, f.artifacts, f.foreign, path.join(f.login, ".credentials.json")].map(real);
      for (const mount of mounts) {
        for (const location of forbidden) expect(inside(location, mount.source) || inside(mount.source, location) && !inside(mount.source, real(own))).toBe(false);
        expect(/docker\.sock|podman\.sock/.test(mount.source)).toBe(false);
      }
      expect(existsSync(f.marker)).toBe(false);
    }
  });

  test("an Operator container reaches only the run's tools, relay and proxy", async () => {
    const f = await fixture();
    await f.chat();
    await f.stopped();
    const runs = await f.fake.runs();
    expect(runs).toHaveLength(2);
    const holders = await f.fake.holders();
    const ids = f.store.listRunsByKind("steering", 10).map((run) => run.id);
    for (const [index, argv] of runs.entries()) {
      const n = index + 1;
      const own = path.join(f.artifacts, ids.find((id) => (holders[index] ?? []).some((line) => line.includes(id))) ?? ids[index]!);
      // The run's own scoped Conveyor server only: its context file lies under the run's artifacts directory.
      const servers = (await f.fake.mcpConfig(n))!.mcpServers;
      expect(Object.keys(servers)).toEqual(["conveyor"]);
      const context = servers.conveyor!.args[servers.conveyor!.args.indexOf("--context") + 1]!;
      expect(inside(real(context), real(f.artifacts))).toBe(true);
      expect(path.basename(path.dirname(real(context)))).toMatch(/^[0-9a-f-]{36}$/);
      // The relay's base URL and only its placeholder stand in for the login.
      const env = await f.fake.env(n);
      expect(env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeTruthy();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).not.toBe(REAL_TOKEN);
      expect(variableArguments(argv)).toEqual([]);
      // The real login is in no environment file, argument or file of the run's own folders.
      expect(JSON.stringify(env) + argv.join("\n")).not.toContain(REAL_TOKEN);
      const files = async (directory: string): Promise<string[]> => (await readdir(directory, { withFileTypes: true }).catch(() => [])).flatMap((entry) => (entry.isDirectory() ? [] : [path.join(directory, entry.name)]));
      for (const mount of mountsOf(argv).filter((mount) => inside(mount.source, f.root) && !mount.source.endsWith("node_modules"))) {
        for (const file of await files(mount.source)) expect(await readFile(file, "utf8").catch(() => "")).not.toContain(REAL_TOKEN);
      }
      // The holder forwards the relay, the proxy and the MCP route of this run, and the service's MCP socket, and nothing else.
      const forwards = forwardsOf(holders[index]!);
      const sockets = forwards.map((forward) => forward.socket);
      expect(sockets).toContain(f.mcpSocket);
      expect(new Set(sockets).size).toBe(sockets.length);
      for (const socket of sockets) expect(socket === f.mcpSocket || (inside(socket, real(f.artifacts)) && /\/net\//.test(socket)) || inside(socket, f.artifacts)).toBe(true);
      expect(sockets.every((socket) => !inside(socket, f.foreign))).toBe(true);
      expect(own.startsWith(f.artifacts)).toBe(true);
    }
  });

  test("an Operator or stop-explanation run without a usable container fails and starts nothing", async () => {
    for (const cause of ["no runtime", "cannot pull", "no engine"] as const) {
      const f = await fixture({ runtime: cause !== "no runtime" });
      if (cause === "cannot pull") { await f.fake.flag("fail-inspect"); await f.fake.flag("fail-pull"); }
      if (cause === "no engine") await rm(path.join(f.fake.bin, "docker"));
      const chat = await f.chat();
      const run = f.store.getRun(chat)!;
      expect(run.status).toBe("failed");
      const reason = (run.result as { reason: string }).reason;
      await f.stopped();
      const [stopReason] = f.stopFailures().map((failure) => failure.reason);
      const expected = { "no runtime": ["settings.containerRuntime"], "cannot pull": [IMAGE, "could not pull"], "no engine": ["docker", "not installed"] }[cause];
      for (const text of expected) {
        expect(reason).toContain(text);
        expect(stopReason).toContain(text);
      }
      expect(await f.fake.runs()).toEqual([]);
      expect(await f.fake.bwrap()).toBe("");
      expect(existsSync(f.marker)).toBe(false);
    }
  });
});

describe("the Operator's other outcomes in a container", () => {
  test("a harness that fails, or ends with no report, is recorded failed with its reason, and its container is gone", async () => {
    for (const [behaviour, reason] of [
      ['echo "model unavailable" >&2; status=1', "model unavailable"],
      ["echo '{\"type\":\"system\"}'", "result event"],
    ] as const) {
      const f = await fixture();
      await f.fake.behave(behaviour);
      const run = f.store.getRun(await f.chat())!;
      expect(run.status).toBe("failed");
      expect((run.result as { reason: string }).reason).toContain(reason);
      expect(f.store.listRunEvents(run.id).some((event) => event.type === "report")).toBe(false);
      expect(f.fake.containers()).toEqual([]);
    }
  });

  test("a second request is refused while one runs, and closing the service interrupts the run and removes its container", async () => {
    const f = await fixture();
    await f.fake.behave("exec sleep 300");
    await expect(f.service.startSteering("")).rejects.toThrow("between 1 and 12000 characters");
    const runId = await f.service.startSteering("x");
    await until(() => f.fake.containers().some((name) => name.startsWith("conveyor-agent-")));
    await expect(f.service.startSteering("y")).rejects.toThrow("A steering agent is already running");
    expect(await f.fake.runs()).toHaveLength(1);
    await f.service.close();
    const reopened = await ConveyorStore.open(path.join(f.root, "state/conveyor.sqlite"));
    cleanups.push(() => reopened.close());
    expect(reopened.getRun(runId)!.status).toBe("interrupted");
    await until(() => f.fake.containers().length === 0);
    expect(await f.fake.bwrap()).toBe("");
  });
});

export type { Fixture };
