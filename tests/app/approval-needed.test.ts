import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ChangedPathsResult, CodeHost } from "../../src/codehost/types";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { ENTRY_APPROVAL_TASK_ID } from "../../src/engine/stage-executor";
import { ConsoleSink, log } from "../../src/log/logger";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { boardSelectionFromUrl, boardViewModel } from "../../src/web/app/derive";
import { normalizeDashboard } from "../../src/web/model";
import type { DashboardViewModel } from "../../src/web/types";
import { dashboardViews } from "../support/dashboard";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";
import { githubPlugins } from "../support/plugins";
import { renderDashboard } from "../support/render-dashboard";

const directories: string[] = [];
let delivery: DeliveryWorld | null = null;
afterEach(async () => {
  log.configure({ sinks: [new ConsoleSink()] });
  await delivery?.close();
  delivery = null;
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const H1 = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const H2 = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const PATTERNS = '[".github/workflows/**", "quality/**", "bunfig.toml"]';
const PR = "github:owner/repo#pr-5";
const PR_URL = "https://example.com/pull/5";
const SECRET = "session-secret-that-is-at-least-thirty-two-bytes";
const SELECTION = { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: null } as const;

interface Options { gate?: string; entry?: boolean; name?: string; stageId?: string }

/** Real service, store, views and routes over a configured review stage; only the code host and the issue adapter are fakes. */
async function setup(options: Options = {}) {
  const stageId = options.stageId ?? "review";
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-approval-needed-"));
  directories.push(root);
  log.configure({ sinks: [] });
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath, { recursive: true });
  await writeFile(path.join(root, "instructions.md"), "Work.");
  await writeFile(path.join(root, "config.yml"), `
settings: { database: ${root}/db.sqlite, logs: ${root}/logs, workspaces: ${root}/workspaces, artifacts: ${root}/artifacts, retries: { infrastructureAttempts: 6, usageLimitAttempts: unlimited, minBackoff: 1s, maxBackoff: 4s } }
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./instructions.md } }
checks: {}
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked, error]
    stages:
      - id: ${stageId}
${options.name ? `        name: ${options.name}\n` : ""}        concurrency: 1
${options.entry ? "        approval: manual\n" : ""}        actions: []
        exit-gate:
          - ${options.gate ?? `{ id: protectedPaths, task: change.protectedPathsApproved, with: { paths: ${PATTERNS} } }`}
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
    ci: { mode: disabled }
`);
  const config = await loadConfig(path.join(root, "config.yml"));
  const store = await ConveyorStore.open(config.settings.database);
  store.recordConfigSnapshot(config.hash, config);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash });
  store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "u", title: "F", body: "", sourceState: "open", labels: ["conveyor", `conveyor:${stageId}`], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.setIssueProjection("issue", { stage: stageId, state: "active", warning: null });
  store.setStageState({ issueId: "issue", stageId, status: "ready", feedbackCycle: 0, configHash: config.hash });
  store.activateEnrollment("issue");
  if (!options.entry) store.upsertPullRequest({ issueId: "issue", id: "pr-5", number: 5, url: PR_URL, state: "open" });
  const host = { head: H1, paths: [] as string[] };
  const codeHost = {
    async getChangeDelivery() { return { change: { id: PR, number: 5, url: PR_URL, state: "open", headSha: host.head, draft: false, mergeable: true, body: "" }, checks: [] }; },
    async getChange() { return { id: PR, number: 5, url: PR_URL, state: "open", headSha: host.head, draft: false, mergeable: true }; },
    async listReviewArtifacts() { return []; },
    async listReviewThreadStates() { return []; },
    async listChangedPaths(): Promise<ChangedPathsResult> { return { available: true, paths: host.paths }; },
  } as unknown as CodeHost;
  const labels = ["conveyor", `conveyor:${stageId}`];
  const sourceIssue = () => ({ id: "issue", number: 1, url: "u", title: "F", body: "", state: "open", labels, updatedAt: "2026-01-01T00:00:00Z" });
  const github = {
    async replaceConveyorLabels() {}, async upsertStatusComment() { return 1; }, async collaboratorPermission() { return "write" as const; },
    async getIssue() { return sourceIssue(); }, async listIssues() { return [sourceIssue()]; },
    async getIssueProvenance() { return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } }; },
    async listSubIssues() { return []; }, async listDependencies() { return []; },
  };
  const service = new ConveyorService(config, store, github as never, { plugins: githubPlugins(config, github as never) });
  service.drain("tests: nothing executes");
  const internals = service as unknown as { codeHostFor: () => CodeHost; retryLater: () => void; execute(issue: StoredIssue, signal: AbortSignal): Promise<boolean> };
  internals.codeHostFor = () => codeHost;
  internals.retryLater = () => {};
  const execute = async () => {
    store.setStageState({ issueId: "issue", stageId, status: "ready", feedbackCycle: 0, configHash: config.hash });
    await internals.execute(store.getIssue("issue")!, new AbortController().signal);
  };
  return { stageId, service, store, host, execute, cursor: () => store.executions().getCursor("issue"), epoch: () => store.executions().stageEpoch("issue"), ...webOf(service) };
}

/** The real route and command bus over the service; only accounts and sessions are stubbed. */
function webOf(service: ConveyorService) {
  const accounts = [
    { id: "admin-1", username: "admin", role: "superuser" as const, avatar: "🐼", sessionVersion: 1, passwordHash: hashPassword("admin password", { salt: "0123456789abcdef" }) },
    { id: "reader-1", username: "reader", role: "user" as const, avatar: "🦊", sessionVersion: 1, passwordHash: hashPassword("reader password", { salt: "abcdef0123456789" }) },
  ];
  const auth = createWebAuth({
    passwordHash: undefined, sessionSecret: SECRET,
    accountById: (id) => accounts.find((account) => account.id === id) ?? null,
    accountByUsername: (username) => accounts.find((account) => account.username === username) ?? null,
  });
  const handler = createWebHandler({
    auth, username: "operator", isReady: () => true, webhookPath: "/hooks/github", maxBodyBytes: 4096,
    dispatch: (name: never, input: never, actor: never) => service.commands.dispatch(name, input, actor),
  } as never);
  const cookie = auth.createSession(accounts[0]!)!.cookie.split(";", 1)[0]!;
  const post = (fields: Record<string, string>, asReader = false) => {
    const session = asReader ? auth.createSession(accounts[1]!)!.cookie.split(";", 1)[0]! : cookie;
    const body = new URLSearchParams(fields);
    body.set("csrf", auth.getSession(session)!.csrfToken);
    return handler(new Request("http://localhost/manual-gates/approve", {
      method: "POST", headers: { cookie: session, "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body,
    }));
  };
  return { post };
}

const ACCOUNTS = {
  admin: { id: "admin-1", username: "admin", role: "superuser", avatar: "🐼" },
  reader: { id: "reader-1", username: "reader", role: "user", avatar: "🦊" },
} as const;

/** The board page as `who` sees it now, with the item page open when `selected`. */
/** The board as the browser draws it from the live model; with `selected`, the item's page as the server draws it. */
function page(service: ConveyorService, who: keyof typeof ACCOUNTS = "admin", selected = false) {
  const model: DashboardViewModel = { ...dashboardViews(service).dashboard("csrf", { ...SELECTION, issueId: selected ? "issue" : null }), account: ACCOUNTS[who] };
  if (selected) return { model, html: renderDashboard(model) };
  const live = boardViewModel({ model: normalizeDashboard(model), account: ACCOUNTS[who], csrfToken: model.csrfToken, selection: boardSelectionFromUrl(new URL("https://conveyor.example.com/board")) });
  return { model, html: renderDashboard({ ...live, account: ACCOUNTS[who] }) };
}
const needsYouOf = (html: string) => html.slice(html.indexOf('<section class="needs-you'), html.indexOf("</section>", html.indexOf('<section class="needs-you')));
/** The entries of the Needs you cards above the track. */
const rowsOf = (html: string) => needsYouOf(html).split("<article ").slice(1).map((row) => `<article ${row.slice(0, row.indexOf("</article>"))}`);
const approvalRows = (html: string) => rowsOf(html).filter((row) => row.includes("needs-you-entry--approval"));
/** The approval banner of the item's page. */
const bannerIn = (service: ConveyorService, who: keyof typeof ACCOUNTS = "admin") => bannerOf(page(service, who, true).html);
const bannerOf = (html: string) => {
  const start = html.indexOf("data-approval-banner");
  return start < 0 ? "" : html.slice(start, html.indexOf("</section>", start));
};
const textOf = (html: string) => html.replaceAll(/<[^>]*>/g, " ").replaceAll(/\s+/g, " ").replaceAll("&#39;", "'");
/** The hidden fields of the form in `html`. */
const fieldsOf = (html: string) => {
  const form = html.slice(html.lastIndexOf("<form", html.indexOf('action="/manual-gates/approve"')));
  const fields: Record<string, string> = {};
  for (const match of form.slice(0, form.indexOf("</form>")).matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)) fields[match[1]!] = match[2]!;
  return fields;
};

async function protectedWorld(paths = ["quality/rules.yml"], options: Options = {}) {
  const w = await setup(options);
  w.host.paths = paths;
  await w.execute();
  expect(w.cursor()).toMatchObject({ list: "exit-gate", taskInstanceId: "protectedPaths", state: "pending", wakeAt: null });
  return w;
}

describe("a waiting protected-paths gate", () => {
  test("is one approval card, never a stop, and the item's page gives the reason, only the matched files and the change link", async () => {
    const w = await protectedWorld(["src/a.ts", ".github/workflows/ci.yml", "quality/rules.yml", "bunfig.toml", "README.md"]);
    const { html } = page(w.service);
    const rows = rowsOf(html);
    expect(rows).toHaveLength(1);
    expect(needsYouOf(html)).toContain('data-count="1"');
    expect(rows[0]).toContain("needs-you-entry--approval");
    expect(rows[0]).toContain(">Approve protected files</h3>");
    const banner = bannerIn(w.service);
    const text = textOf(banner);
    expect(text).toContain("Approve protected files");
    expect(text).toMatch(/modifies protected files/);
    for (const path of [".github/workflows/ci.yml", "quality/rules.yml", "bunfig.toml"]) expect(text).toContain(path);
    expect(text).not.toContain("src/a.ts");
    expect(text).not.toContain("README.md");
    expect(banner).toContain(`<a href="${PR_URL}"`);
    await w.service.close();
  });

  test("shows its matched paths as text, never as HTML", async () => {
    const w = await protectedWorld(["quality/<script>alert(1)</script>.yml"]);
    const row = bannerIn(w.service);
    expect(row).toContain("quality/&lt;script>alert(1)&lt;/script>.yml");
    expect(row).not.toContain("<script>alert(1)</script>");
    await w.service.close();
  });

  test("lists the paths matched for the new head only", async () => {
    const w = await protectedWorld(["quality/rules.yml"]);
    w.host.head = H2;
    w.host.paths = ["bunfig.toml"];
    await w.execute();
    const text = textOf(bannerIn(w.service));
    expect(text).toContain("bunfig.toml");
    expect(text).not.toContain("quality/rules.yml");
    await w.service.close();
  });

  test("is not listed before the gate is reached nor after the approval woke the item", async () => {
    const w = await setup();
    w.host.paths = ["quality/rules.yml"];
    expect(rowsOf(page(w.service).html)).toEqual([]);
    expect(page(w.service).html).toContain("Nothing needs you");
    await w.execute();
    expect(approvalRows(page(w.service).html)).toHaveLength(1);
    w.service.approveManualGate("issue", w.stageId, "protectedPaths", ACCOUNTS.admin, H1);
    await w.service.eventsSettled();
    await w.execute();
    expect(w.cursor()).toBeNull();
    expect(page(w.service).html).toContain("Nothing needs you");
    expect(page(w.service).html).toContain('data-count="0"');
    await w.service.close();
  });

  test("the board keeps the item in Needs you, not under the track, and its station's panel lists it as needing you", async () => {
    const w = await protectedWorld();
    const { model, html: drawn } = page(w.service);
    expect(approvalRows(drawn)).toHaveLength(1);
    expect(drawn).not.toMatch(/<article[^>]*data-issue-id="issue"/);
    const panel = drawn.slice(drawn.indexOf('<section class="station-group" aria-label="Needs you"'));
    expect(panel.slice(0, panel.indexOf("</section>"))).toContain(`href="/issues/${model.needsYou[0]!.repository}/${model.needsYou[0]!.number}"`);
    expect(panel.slice(0, panel.indexOf("</section>"))).not.toContain("andon--stop");
    await w.service.close();
  });

  test("a user who is not a superuser sees the card and the reason and files, and no Approve button", async () => {
    const w = await protectedWorld();
    const row = approvalRows(page(w.service, "reader").html)[0]!;
    expect(textOf(row)).toContain("A superuser must decide");
    expect(row).not.toContain("/manual-gates/approve");
    const banner = textOf(bannerIn(w.service, "reader"));
    expect(banner).toMatch(/modifies protected files/);
    expect(banner).toContain("quality/rules.yml");
    expect(banner).toMatch(/a superuser must approve/i);
    await w.service.close();
  });

  test("Approve on the card records the receipt for the head shown and the item leaves the gate", async () => {
    const w = await protectedWorld();
    const fields = fieldsOf(approvalRows(page(w.service).html)[0]!);
    expect(fields).toMatchObject({ issueId: "issue", stageId: "review", gateId: "protectedPaths", headSha: H1 });
    const response = await w.post(fields);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
    expect(w.store.manualGates().getHeadApproval("issue", "review", "protectedPaths", w.epoch(), 1, H1)).toMatchObject({ accountName: "admin" });
    await w.service.eventsSettled();
    await w.execute();
    expect(w.cursor()).toBeNull();
    expect(w.store.listStageTransitions("issue")).toContainEqual(expect.objectContaining({ fromStage: "review", kind: "advance", status: "completed" }));
    await w.service.close();
  });

  test("the banner shows the reason, files and link, and its Approve records the approval", async () => {
    const w = await protectedWorld(["quality/rules.yml", "bunfig.toml", ".github/workflows/ci.yml"]);
    const banner = bannerIn(w.service);
    expect(/data-approval-reason[^>]*>([^<]*)</.exec(banner)?.[1]).toMatch(/modifies protected files/);
    for (const path of ["quality/rules.yml", "bunfig.toml", ".github/workflows/ci.yml"]) expect(banner).toContain(path);
    expect(banner).toContain(`<a href="${PR_URL}"`);
    expect(banner).toContain("action-button--primary");
    const response = await w.post(fieldsOf(banner));
    expect(response.status).toBe(200);
    expect(w.store.manualGates().getHeadApproval("issue", "review", "protectedPaths", w.epoch(), 1, H1)).not.toBeNull();
    await w.service.eventsSettled();
    await w.execute();
    expect(w.cursor()).toBeNull();
    await w.service.close();
  });

  test("a non-superuser's banner has no form and the route refuses their post", async () => {
    const w = await protectedWorld();
    const { html } = page(w.service, "reader", true);
    expect(bannerOf(html)).toMatch(/a superuser must approve/i);
    expect(bannerOf(html)).not.toContain("<form");
    const fields = fieldsOf(approvalRows(page(w.service).html)[0]!);
    expect((await w.post(fields, true)).status).toBe(403);
    expect(w.store.manualGates().getHeadApproval("issue", "review", "protectedPaths", w.epoch(), 1, H1)).toBeNull();
    await w.service.close();
  });

  test("a stale card is refused with a plain message and records nothing for either head", async () => {
    const w = await protectedWorld();
    const stale = fieldsOf(approvalRows(page(w.service).html)[0]!);
    w.host.head = H2;
    w.host.paths = ["quality/x.yml"];
    await w.execute();
    const wakeBefore = w.cursor()!.wakeAt;
    const refused = await w.post(stale);
    expect(refused.status).toBe(409);
    const message = ((await refused.json()) as { error: string }).error;
    expect(message).toContain("new commits");
    expect(message).toContain("reviewed again");
    expect(message).not.toContain("different head");
    for (const head of [H1, H2]) expect(w.store.manualGates().getHeadApproval("issue", "review", "protectedPaths", w.epoch(), 1, head)).toBeNull();
    expect(w.store.events().read({ type: "gate.approved" })).toEqual([]);
    expect(w.cursor()).toMatchObject({ state: "pending", wakeAt: wakeBefore });
    expect(approvalRows(page(w.service).html)).toHaveLength(1);
    await w.service.close();
  });

  test("an item that stopped in needs-input with the gate still parked is one stopped card", async () => {
    const w = await protectedWorld();
    w.store.setIssueProjection("issue", { stage: "review", state: "needs-input", warning: null });
    const { html, model } = page(w.service);
    const section = needsYouOf(html);
    expect(rowsOf(html)).toHaveLength(1);
    expect(section).toContain("needs-you-entry--stopped");
    expect(section).not.toContain("needs-you-entry--approval");
    expect(section).toContain('data-count="1"');
    expect(model.needsYou.map((issue) => issue.approval ?? null)).toEqual([null]);
    await w.service.close();
  });
});

describe("the live model", () => {
  test("keeps every approval field, so the browser has what the server knows", async () => {
    const w = await protectedWorld(["quality/rules.yml", "bunfig.toml"]);
    const { model } = page(w.service);
    const approval = model.needsYou[0]!.approval;
    expect(approval?.paths).toEqual(["quality/rules.yml", "bunfig.toml"]);
    expect(normalizeDashboard(model).items[model.needsYou[0]!.id]?.approval).toEqual(approval);
    await w.service.close();
  });
});

describe("a waiting configured manual gate", () => {
  test("says the configuration requires a person's approval, names the stage by its configured name and approves", async () => {
    const w = await setup({ name: "Security review", gate: "{ id: ciGate, task: change.mergeable, manual: true }" });
    await w.execute();
    expect(w.cursor()).toMatchObject({ taskInstanceId: "ciGate", state: "pending", wakeAt: null });
    const { html } = page(w.service);
    const rows = approvalRows(html);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(">Approve to leave Security review</h3>");
    const text = textOf(bannerIn(w.service));
    expect(text).toContain("requires a person's approval before the item leaves Security review");
    expect(text).not.toContain("review · ciGate");
    expect(text).not.toContain("Configured manual requirement");
    const fields = fieldsOf(rows[0]!);
    expect(fields.headSha).toBeUndefined();
    expect((await w.post(fields)).status).toBe(200);
    expect(w.store.manualGates().getApproval("issue", "review", "ciGate", w.epoch(), 1)).toMatchObject({ accountName: "admin" });
    await w.service.eventsSettled();
    await w.execute();
    expect(w.cursor()).toBeNull();
    await w.service.close();
  });

  test("a stage without a name is named as the board column names it", async () => {
    const w = await setup({ stageId: "code-review", gate: "{ id: ciGate, task: change.mergeable, manual: true }" });
    await w.execute();
    const { html, model } = page(w.service);
    const column = model.stages.find((stage) => stage.id === "stage:code-review" || stage.id === "code-review")!;
    expect(column.name).toBe("Code Review");
    expect(approvalRows(html)[0]).toContain(">Approve to leave Code Review</h3>");
    expect(textOf(bannerIn(w.service))).toContain("before the item leaves Code Review");
    await w.service.close();
  });
});

describe("a waiting entry approval", () => {
  test("says the configuration requires approval before work starts, has no change link, and Approve starts the work", async () => {
    const w = await setup({ entry: true, name: "Build", gate: "{ id: pushed, task: change.mergeable }" });
    await w.execute();
    expect(w.cursor()).toMatchObject({ list: "actions", taskInstanceId: ENTRY_APPROVAL_TASK_ID, state: "pending", wakeAt: null });
    const rows = approvalRows(page(w.service).html);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain(">Approve to start Build</h3>");
    const banner = bannerIn(w.service);
    const text = textOf(banner);
    expect(text).toContain("requires a person's approval before work starts in Build");
    expect(text).not.toContain("Entry approval");
    expect(text).not.toContain("Configured entry approval");
    expect(banner).not.toContain('href="https://');
    expect(banner).not.toContain('href=""');
    const fields = fieldsOf(rows[0]!);
    expect(fields.gateId).toBe(ENTRY_APPROVAL_TASK_ID);
    expect((await w.post(fields)).status).toBe(200);
    expect(w.store.manualGates().getApproval("issue", "review", ENTRY_APPROVAL_TASK_ID, w.epoch(), 1)).toMatchObject({ accountName: "admin" });
    await w.service.eventsSettled();
    expect(w.cursor()?.wakeAt).toEqual(expect.any(String));
    expect(approvalRows(page(w.service).html)).toHaveLength(0);
    await w.service.close();
  });
});

describe("a waiting board approval", () => {
  test("says the approval label requires approval before the item leaves the stage, and Approve moves the item on", async () => {
    const label = "conveyor:review:approval-required";
    delivery = await deliveryWorld();
    const w = delivery;
    w.editLabelsOnGitHub((current) => [...current, label]);
    await w.service.syncRepository("conveyor");
    await w.drive(80, () => {
      const cursor = w.store.executions().getCursor("issue");
      return cursor?.taskInstanceId === "board-approval" && cursor.state === "pending" && cursor.wakeAt === null;
    });
    const view = () => page(w.service);
    const { html, model } = view();
    const rows = approvalRows(html);
    expect(rows).toHaveLength(1);
    const column = model.stages.find((stage) => stage.id === "stage:review" || stage.id === "review")!;
    const text = textOf(bannerIn(w.service));
    expect(text).toContain(`approval label requires a person's approval before it leaves ${column.name}`);
    const fields = fieldsOf(rows[0]!);
    expect(fields.gateId).toBeUndefined();
    expect(fields.headSha).toBeUndefined();
    const { post } = webOf(w.service);
    expect((await post(fields)).status).toBe(200);
    const cursor = w.store.executions().getCursor("issue")!;
    expect(w.store.manualGates().getBoardApproval("issue", "review", cursor.stageEpoch, cursor.attempt)).toMatchObject({ accountName: "admin" });
    await w.service.eventsSettled();
    await w.drive(80, () => w.store.getIssue("issue")!.projectedStage === "merge");
    expect(w.store.listStageTransitions("issue")).toContainEqual(expect.objectContaining({ fromStage: "review", toStage: "merge", status: "completed" }));
    expect(approvalRows(view().html)).toHaveLength(0);
  }, 60_000);
});
