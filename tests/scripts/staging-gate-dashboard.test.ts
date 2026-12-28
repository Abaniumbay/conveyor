// The gate's dashboard reader against the real dashboard server and a real Chromium: a stored stopped item, an account, a page.
import { afterEach, describe, expect, test as bunTest } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";

import { openDashboard, readDashboardWhy } from "../../scripts/staging-gate";
import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { explainStop, type RecordedExplanation } from "../../src/core/stop-explanation";
import { ConveyorStore } from "../../src/db/store";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { webDependenciesOf } from "../support/dashboard";

const test = (name: string, body: () => Promise<void>) => bunTest(name, body, 120_000);
const PASSWORD = "correct horse";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const explanation = (cause: string): RecordedExplanation => ({
  whatHappened: "The builder stopped.", cause, certainty: "certain", holdsUp: "Nothing finished is at risk.", whoActs: "You: pick an option below.",
  options: [
    { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "It may pass.", cost: "Uses another agent run." },
    { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
  ],
});

/** A real service over a real store with two stopped items, behind the real dashboard handler on a local port. */
async function dashboardWorld() {
  const root = await mkdtemp(path.join(tmpdir(), "staging-gate-dashboard-"));
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  cleanups.push(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const config = {
    hash: "h", root,
    settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
    labels: {
      enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
      states: { done: "conveyor:done", "needs-intervention": "conveyor:needs-intervention" },
      metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
    },
    pipelines: { default: { stages: ["implementation", "review"].map((id) => ({ id, run: { type: "agent", agent: "worker" }, actions: [], exitGate: [], concurrency: 1 })) } },
    repositories: { repo: { source: "github", address: "owner/my-app", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
    agents: {}, sources: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  const service = new ConveyorService(config, store, {} as never);
  let sequence = 0;
  const stopItem = (id: string, number: number, cause: string) => {
    store.upsertIssue({
      id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Item ${number}`, body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-11-04T10:00:00Z",
    });
    store.activateEnrollment(id);
    store.setIssueProjection(id, { stage: "implementation", state: "needs-intervention", warning: null });
    const stopId = `t${String(++sequence).padStart(4, "0")}`;
    store.beginStageTransition({ id: stopId, issueId: id, fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null, detail: { reason: cause, requiredFixes: [], resultStatus: null } });
    store.completeStageTransition(stopId);
    store.stopExplanations().record(id, stopId, explanation(cause));
  };
  stopItem("one", 1, "ERROR: staging scenario: round 2\nsecond line of the log");
  stopItem("two", 2, "ERROR: staging deploy: the target refused the release");
  const auth = createWebAuth({ passwordHash: hashPassword(PASSWORD, { salt: "0123456789abcdef" }), sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", secureCookies: false, username: "gate" });
  const handler = createWebHandler(webDependenciesOf(service, auth, "gate"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  cleanups.push(() => server.stop(true));
  return { service, store, address: `http://127.0.0.1:${server.port}`, whyOf: (id: string) => explainStop(store, id)!.why };
}

const collapse = (text: string | null) => (text ?? "").replace(/\s+/g, " ").trim();

describe("the gate's dashboard reader", () => {
  test("AC-23.1 returns the Why Chromium renders on the item's page, the recorded why", async () => {
    const world = await dashboardWorld();
    const account = { address: world.address, username: "gate", password: PASSWORD };
    const shown = await readDashboardWhy(account, "repo", 1);
    expect(collapse(shown)).toBe(collapse(world.whyOf("one")));
    expect(shown).toContain("ERROR: staging scenario: round 2");

    // The same text is in the element of the page itself, read by a plain signed-in page.
    const browser: Browser = await chromium.launch({ headless: true });
    cleanups.push(() => browser.close());
    const page = await browser.newPage();
    await page.goto(`${world.address}/login`);
    await page.locator('input[name="username"]').fill("gate");
    await page.locator('input[name="password"]').fill(PASSWORD);
    await Promise.all([page.waitForURL("**/board"), page.locator('button[type="submit"]').click()]);
    await page.goto(`${world.address}/issues/repo/1`);
    expect(collapse(await page.locator('[data-stop-part="why"]').first().textContent())).toBe(collapse(shown));
  });

  test("AC-23.2 each item's page gives its own Why", async () => {
    const world = await dashboardWorld();
    const session = await openDashboard({ address: world.address, username: "gate", password: PASSWORD });
    cleanups.push(() => session.close());
    const first = await session.why("repo", 1);
    const second = await session.why("repo", 2);
    expect(collapse(first)).toBe(collapse(world.whyOf("one")));
    expect(collapse(second)).toBe(collapse(world.whyOf("two")));
    expect(collapse(first)).not.toBe(collapse(second));
    expect(await session.why("repo", 99)).toBeNull();
  });

  test("AC-14.1 reads who cleared a stop from the dashboard's report: the Operator for one item, nobody for another", async () => {
    const world = await dashboardWorld();
    const stopId = world.store.sqlite().query("SELECT id FROM stage_transitions WHERE issue_id = 'one' AND kind = 'stopped'").get() as { id: string };
    world.store.sqlite().query("INSERT INTO stop_clearances(stop_id, issue_id, actor, created_at) VALUES (?, 'one', 'Operator', ?)").run(stopId.id, new Date().toISOString());
    // A stop counts as cleared once the item moved on after it.
    world.store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES ('t9000', 'one', 'implementation', 'review', 'completed', ?, ?, 'advanced')")
      .run(new Date(Date.now() + 1000).toISOString(), new Date(Date.now() + 1000).toISOString());
    const session = await openDashboard({ address: world.address, username: "gate", password: PASSWORD });
    cleanups.push(() => session.close());
    expect(await session.clearedBy("repo", 1)).toBe("Operator");
    expect(await session.clearedBy("repo", 2)).not.toBe("Operator");
  });

  test("AC-24.1 a wrong password or an unknown account fails the sign-in and returns no page text", async () => {
    const world = await dashboardWorld();
    for (const account of [{ username: "gate", password: "wrong" }, { username: "nobody", password: PASSWORD }]) {
      const error = await readDashboardWhy({ address: world.address, ...account }, "repo", 1).then(() => null, (failure: Error) => failure);
      expect(error?.message).toContain("cannot sign in to the dashboard");
      expect(error?.message).not.toContain(account.password);
    }
  });
});

describe("the gate as a process", () => {
  /** Runs scripts/staging-gate.ts with a `gh` that only logs its arguments and a `conveyor` that reports the checked-out commit. */
  async function gate(address: string, environment: Record<string, string>, extra: string[]) {
    const directory = await mkdtemp(path.join(tmpdir(), "staging-gate-process-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const commit = (await new Response(Bun.spawn(["git", "rev-parse", "HEAD"], { cwd: path.resolve(import.meta.dir, "../.."), stdout: "pipe" }).stdout).text()).trim();
    const log = path.join(directory, "gh.log");
    await Bun.write(path.join(directory, "gh"), `#!/bin/sh\necho "$@" >> "${log}"\n`);
    await Bun.write(path.join(directory, "conveyor"), `#!/bin/sh\necho '{"service":{"version":{"commit":"${commit}"}}}'\n`);
    await Bun.spawn(["chmod", "+x", path.join(directory, "gh"), path.join(directory, "conveyor")]).exited;
    const { STAGING_GATE_DASHBOARD_PASSWORD: _ignored, ...inherited } = process.env;
    const child = Bun.spawn(["bun", "scripts/staging-gate.ts",
      "--conveyor", path.join(directory, "conveyor"), "--home", directory, "--sample", "owner/my-app", "--repository", "repo", "--source", "owner/conveyor",
      ...extra,
    ], { cwd: path.resolve(import.meta.dir, "../.."), env: { ...inherited, PATH: `${directory}:${process.env.PATH}`, ...environment }, stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { out, code, calls: (await Bun.file(log).text()).trim().split("\n") };
  }

  test("AC-24.2 a sign-in that is refused records a failing status, exits 1 and creates no item", async () => {
    const world = await dashboardWorld();
    const result = await gate(world.address, { STAGING_GATE_DASHBOARD_PASSWORD: "wrong password" }, ["--dashboard", world.address, "--dashboard-user", "gate"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("problem: cannot sign in to the dashboard");
    expect(result.out).not.toContain("wrong password");
    const statuses = result.calls.filter((call) => call.includes("context=staging-gate"));
    expect(statuses).toHaveLength(2);
    expect(statuses[0]).toContain("state=pending");
    expect(statuses[1]).toContain("state=failure");
    expect(statuses[1]).toContain("description=cannot sign in to the dashboard");
    expect(statuses[1]).not.toContain("wrong password");
    expect(result.calls.some((call) => call.includes("issue create"))).toBe(false);
  });

  test("AC-24.3 a missing dashboard account is a problem, not a skipped check", async () => {
    const world = await dashboardWorld();
    const result = await gate(world.address, {}, ["--dashboard", world.address, "--dashboard-user", "gate"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("problem: the dashboard account is not given: STAGING_GATE_DASHBOARD_PASSWORD missing");
    expect(result.calls.filter((call) => call.includes("state=failure"))).toHaveLength(1);
    expect(result.calls.some((call) => call.includes("issue create"))).toBe(false);
  });
});
