import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { ReviewFindings } from "../../src/db/review-findings";
import { ItemTodos } from "../../src/db/todos";
import type { TaskDeps } from "../../src/tasks/deps";
import { buildHandover, HANDOVER_LIMITS } from "../../src/tasks/handover";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function git(cwd: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out: out.trim(), code };
}

async function setup(options: { ci?: "ok" | "throws" | "none"; changeHead?: string; ignoreChecks?: string[]; noSplit?: boolean; artifactError?: Error; plans?: unknown[] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-handover-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "T", body: "", sourceState: "open", labels: options.noSplit ? ["workflow:keep-whole"] : [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  store.activateEnrollment("i1");
  if (options.changeHead !== undefined) store.upsertPullRequest({ issueId: "i1", id: "github:o/r#5", number: 5, url: "https://x/pull/5", state: "open" });
  const workspace = path.join(root, "ws");
  await mkdir(workspace);
  const listed: Array<{ name: string; state: string }> = [];
  const requestedHeads: string[] = [];
  const artifacts: Array<Record<string, unknown>> = [];
  const deps = {
    store, git: {} as never,
    config: { plans: options.plans ?? [], labels: { metadata: { noSplit: "workflow:keep-whole" } }, repositories: { repo: { ci: { ignoreChecks: options.ignoreChecks ?? [] } } }, agents: { kaveh: { name: "Kaveh", title: "Implementer" }, jamshid: { name: "Jamshid", title: "Implementer" } } },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1",
    codeHost: options.changeHead === undefined ? null : {
      listReviewArtifacts: async () => {
        if (options.artifactError) throw options.artifactError;
        return artifacts;
      },
      listReviewThreadStates: async () => [],
      getChangeDelivery: async () => ({ change: { number: 5, url: "https://x/pull/5", headSha: options.changeHead, mergeable: true }, checks: [] }),
    },
    ci: options.ci === "none" ? undefined : {
      provider: () => ({
        list: async (_change: unknown, head: string) => {
          requestedHeads.push(head);
          if (options.ci === "throws") throw new Error("provider down");
          return listed.map((run, index) => ({ id: String(index), url: null, canRerun: false, hasLog: false, ...run }));
        },
      }),
    },
  } as unknown as TaskDeps;
  const build = (agentId = "kaveh", runId = "current") =>
    buildHandover(deps, { runId, stageId: "implementation", agentId, kind: "producer", workspace: { path: workspace, branch: "conveyor/7" } });
  return { store, deps, workspace, listed, artifacts, requestedHeads, build, root };
}

function priorRun(store: ConveyorStore, id: string, agentId: string, result: Record<string, unknown>, status = "succeeded") {
  store.createRun({ id, issueId: "i1", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: "c", startedAt: `2026-01-01T00:00:0${id.length}Z` });
  store.appendRunEvent(id, "execution", { idempotencyKey: "k", agentId });
  store.finishRun(id, { status, exitCode: 0, result, sessionId: null, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "unavailable", durationMs: 1 } } as never);
}

describe("handover", () => {
  test("keeps the newest answered questions and bounds their text", async () => {
    const w = await setup({ ci: "none" });
    for (let index = 0; index < HANDOVER_LIMITS.answeredQuestions + 1; index += 1) {
      const runId = `prior-${index}`;
      w.store.createRun({ id: runId, issueId: "i1", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: "c", startedAt: "2026-01-01T00:00:00Z" });
      const prompt = index === HANDOVER_LIMITS.answeredQuestions
        ? `latest prompt ${"p".repeat(HANDOVER_LIMITS.answeredQuestionText + 1)}`
        : `prompt-${index}`;
      const question = w.store.openQuestion({ issueId: "i1", runId, prompt, reason: "r", options: [] });
      w.store.answerQuestion(question.id, "owner", { answer: index === HANDOVER_LIMITS.answeredQuestions ? `latest answer ${"a".repeat(HANDOVER_LIMITS.answeredQuestionText + 1)}` : `answer-${index}` });
      w.store.sqlite().query("UPDATE questions SET answered_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", question.id);
    }

    const handover = await w.build();
    const answered = handover.answeredQuestions;
    const latest = answered.items.find((item) => item.prompt.startsWith("latest prompt"));

    expect(answered.count).toBe(HANDOVER_LIMITS.answeredQuestions + 1);
    expect(answered.items).toHaveLength(HANDOVER_LIMITS.answeredQuestions);
    expect(answered.items[0]).toMatchObject({ prompt: "prompt-1", answer: "answer-1" });
    expect(latest?.prompt).toHaveLength(HANDOVER_LIMITS.answeredQuestionText);
    expect(latest?.answer).toHaveLength(HANDOVER_LIMITS.answeredQuestionText);
    expect(latest?.prompt.endsWith("…")).toBe(true);
    expect(latest?.answer.endsWith("…")).toBe(true);
    expect(answered.truncated).toMatchObject({ fullState: "conversation.get" });
    expect(answered.truncated?.omitted).toContain("showing the most recent");
    expect(answered.truncated?.omitted).toContain("values beyond");
  });

  test("includes the recorded test plan with case ids and constraints, and states when there is none", async () => {
    const w = await setup({ ci: "none" });
    expect((await w.build()).testPlan).toMatchObject({ recorded: false });
    const plan = { criteriaDigest: "d", cases: [{ id: "AC-1.1", criterionId: "AC-1", proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: "behaviour" }], constraints: { mustNotTouch: ["src/x.ts"], reuse: [], redLines: ["no mocks"] } };
    w.store.upsertIssue({ ...w.store.getIssue("i1")!, body: `<!-- conveyor:test-plan:start -->\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n<!-- conveyor:test-plan:end -->\n` } as never);
    expect((await w.build()).testPlan).toMatchObject({ recorded: true, cases: [{ id: "AC-1.1" }], constraints: { mustNotTouch: ["src/x.ts"], redLines: ["no mocks"] } });
  });

  test("states absence explicitly", async () => {
    const w = await setup({ ci: "none" });
    const h = await w.build();
    expect(h.todos).toMatchObject({ present: false, items: [] });
    expect(h.openFindings).toMatchObject({ count: 0, items: [] });
    expect(h.change).toMatchObject({ exists: false });
    expect(h.previousRun).toMatchObject({ present: false });
    expect(h.worktree).toMatchObject({ branch: "unavailable", headSha: "unavailable", clean: "unavailable", gitOperation: "unavailable" });
  });

  test("states that a labelled item must remain whole", async () => {
    const labelled = await setup({ noSplit: true, ci: "none" });
    expect(await labelled.build()).toMatchObject({
      noSplit: {
        label: "workflow:keep-whole",
        instruction: expect.stringMatching(/must remain one item.*whole scope.*needs-input.*do not create children/i),
      },
    });
    const plain = await setup({ ci: "none" });
    expect(await plain.build()).not.toHaveProperty("noSplit");
  });

  test("AC-4.3: a finding closed as won't fix is not an open finding of the handover", async () => {
    const w = await setup({ changeHead: "head-2" });
    const findings = new ReviewFindings(w.store.sqlite());
    const open = findings.create({ issueId: "i1", runId: null, author: "reviewer", headSha: "head-1", body: "Open one" });
    const advisory = findings.create({ issueId: "i1", runId: null, author: "reviewer", headSha: "head-1", body: "Advisory", priority: "P3" });
    findings.wontFix("i1", advisory.id, "conveyor");
    expect((await w.build()).openFindings).toMatchObject({ count: 1, items: [{ id: open.id }] });
    findings.resolve("i1", open.id, "kaveh");
    expect((await w.build()).openFindings).toMatchObject({ count: 0, items: [], note: "There are no open review findings." });
  });

  test("shows todos, only open findings, the change and CI for the current head", async () => {
    const w = await setup({ changeHead: "head-2" });
    new ItemTodos(w.store.sqlite()).set("i1", [
      { id: "t1", text: "Do A", status: "done" }, { id: "t2", text: "Do B", status: "in_progress", note: "stopped here" },
    ], null, "2026-01-01T00:00:00Z");
    const findings = new ReviewFindings(w.store.sqlite());
    findings.create({ issueId: "i1", runId: null, author: "reviewer", headSha: "head-1", path: "a.ts", line: 3, body: "Open one" });
    const resolved = findings.create({ issueId: "i1", runId: null, author: "reviewer", headSha: "head-1", body: "Closed one" });
    findings.resolve("i1", resolved.id, "kaveh");
    w.listed.push({ name: "Check", state: "failed" }, { name: "Check", state: "passed" }, { name: "E2E", state: "running" });
    const h = await w.build();
    expect(h.todos).toMatchObject({ progress: "1/2 finished", items: [{ id: "t1", status: "done" }, { id: "t2", status: "in_progress", note: "stopped here" }] });
    expect(h.openFindings).toMatchObject({ count: 1, items: [{ author: "reviewer", file: "a.ts", line: 3, text: "Open one" }] });
    expect(h.change).toMatchObject({ number: 5, url: "https://x/pull/5", headSha: "head-2", mergeable: "yes" });
    expect((h.change as { ci: unknown }).ci).toEqual({
      available: true, headSha: "head-2", checks: [{ name: "Check", state: "passed" }, { name: "E2E", state: "running" }], truncated: null,
    });
    expect(w.requestedHeads).toEqual(["head-2"]);
  });

  test("the todo part counts the current round only and its note follows the round rule", async () => {
    const w = await setup({ changeHead: "head-2" });
    const todos = new ItemTodos(w.store.sqlite());
    todos.set("i1", [{ id: "t1", text: "Do A", status: "done" }, { id: "t2", text: "Do B", status: "done" }], null, "2026-01-01T00:00:00Z");
    todos.startRound("i1");
    const empty = (await w.build()).todos as { present: boolean; items: unknown[]; progress: unknown; note: string };
    expect(empty).toMatchObject({ present: false, items: [], progress: null });
    expect(empty.note).toContain("write one for this round's work only");
    todos.set("i1", [{ id: "n1", text: "New A", status: "done" }, { id: "n2", text: "New B", status: "in_progress" }], null, "2026-01-02T00:00:00Z");
    const current = (await w.build()).todos as { items: Array<{ id: string }>; progress: string; note: string };
    expect(current.progress).toBe("1/2 finished");
    expect(current.items.map((item) => item.id)).toEqual(["n1", "n2"]);
    expect(current.note).toContain("continue it");
  });

  test("refreshes native review findings before listing, and leaves out ignored checks", async () => {
    const w = await setup({ changeHead: "head-2", ignoreChecks: ["Flaky"] });
    w.artifacts.push({ providerKey: "thread:1", author: "bot", trusted: true, body: "Fresh native", url: "u", path: "a.ts", line: 2, resolved: false });
    w.listed.push({ name: "Check", state: "passed" }, { name: "Flaky", state: "failed" });
    const h = await w.build();
    expect(h.openFindings).toMatchObject({ count: 1, items: [{ author: "bot", text: "Fresh native" }] });
    expect((h.change as { ci: { checks: unknown } }).ci.checks).toEqual([{ name: "Check", state: "passed" }]);
    w.artifacts[0]!.resolved = true;
    expect((await w.build()).openFindings).toMatchObject({ count: 0 });
  });

  test("does not expose stored native findings when their refreshed trust decision fails", async () => {
    const w = await setup({ changeHead: "head-2", artifactError: new Error("permission lookup unavailable") });
    new ReviewFindings(w.store.sqlite()).importNative("i1", [{
      providerKey: "thread:1", author: "reviewer", trusted: true, body: "Stored finding", url: "u", path: null, line: null, resolved: false,
    }], "head-1", "t1");
    await expect(w.build()).rejects.toThrow("Could not verify native review author trust: permission lookup unavailable");
  });

  test("reports CI that cannot be read or has no results without inventing one", async () => {
    {
      const w = await setup({ changeHead: "h", ci: "throws" });
      expect(((await w.build()).change as { ci: { available: boolean; note: string } }).ci).toMatchObject({ available: false, note: expect.stringContaining("provider down") });
    }
    const empty = await setup({ changeHead: "h" });
    expect(((await empty.build()).change as { ci: unknown }).ci).toMatchObject({ available: true, checks: [], note: expect.stringContaining("No CI results") });
  });

  test("names the previous agent when it differs, and not otherwise", async () => {
    const w = await setup({ ci: "none" });
    priorRun(w.store, "run-a", "kaveh", { outcome: "success", status: "done", summary: "Rebased it" });
    const other = (await w.build("jamshid")).previousRun as Record<string, unknown>;
    expect(other).toMatchObject({ agent: "Kaveh", outcome: "success", status: "done", summary: "Rebased it" });
    expect(String(other.handoff)).toContain("Kaveh");
    expect(((await w.build("kaveh")).previousRun as Record<string, unknown>).handoff).toBeUndefined();
    expect(((await w.build("kaveh", "run-a")).previousRun as Record<string, unknown>).present).toBe(false);
  });

  test("truncates each part and says which tool returns the rest", async () => {
    const w = await setup({ changeHead: "h" });
    new ItemTodos(w.store.sqlite()).set("i1", Array.from({ length: HANDOVER_LIMITS.todos + 5 }, (_, i) => ({ id: `t${i}`, text: "x", status: "pending" as const })), null, "2026-01-01T00:00:00Z");
    const findings = new ReviewFindings(w.store.sqlite());
    for (let i = 0; i < HANDOVER_LIMITS.findings + 2; i++) findings.create({ issueId: "i1", runId: null, author: "r", headSha: "h", body: "y".repeat(HANDOVER_LIMITS.findingText + 10) });
    for (let i = 0; i < HANDOVER_LIMITS.checks + 3; i++) w.listed.push({ name: `c${i}`, state: "passed" });
    priorRun(w.store, "run-a", "kaveh", { outcome: "success", status: "done", summary: "s".repeat(HANDOVER_LIMITS.summary + 50) });
    const h = await w.build();
    expect(h.todos.items).toHaveLength(HANDOVER_LIMITS.todos);
    expect(h.todos.truncated).toMatchObject({ omitted: expect.stringContaining("5 more todos"), fullState: "todo.get" });
    expect(h.openFindings.items).toHaveLength(HANDOVER_LIMITS.findings);
    expect(h.openFindings.truncated).toMatchObject({ omitted: expect.stringContaining("2 more open findings"), fullState: "change.listFindings" });
    expect(h.openFindings.items[0]!.text.length).toBeLessThanOrEqual(HANDOVER_LIMITS.findingText);
    const ci = (h.change as { ci: { checks: unknown[]; truncated: { fullState: string } } }).ci;
    expect(ci.checks).toHaveLength(HANDOVER_LIMITS.checks);
    expect(ci.truncated.fullState).toBe("change.get");
    const previous = h.previousRun as { summary: string; truncated: { fullState: string } };
    expect(previous.summary.length).toBeLessThanOrEqual(HANDOVER_LIMITS.summary);
    expect(previous.truncated.fullState).toBe("conversation.get");
  });

  describe("worktree", () => {
    async function repository(w: Awaited<ReturnType<typeof setup>>) {
      await git(w.workspace, "init", "-b", "main");
      await writeFile(path.join(w.workspace, "f.txt"), "base\n");
      await git(w.workspace, "add", ".");
      await git(w.workspace, "commit", "-m", "base");
      await git(w.workspace, "update-ref", "refs/remotes/origin/main", "HEAD");
    }

    test("reports branch, head, cleanliness and ahead/behind", async () => {
      const w = await setup({ ci: "none" });
      await repository(w);
      await git(w.workspace, "checkout", "-b", "feature");
      await writeFile(path.join(w.workspace, "g.txt"), "g\n");
      await git(w.workspace, "add", ".");
      await git(w.workspace, "commit", "-m", "feature");
      await writeFile(path.join(w.workspace, "dirty.txt"), "d\n");
      expect((await w.build()).worktree).toMatchObject({ branch: "feature", clean: false, gitOperation: "none", againstFetchedBase: { base: "origin/main", ahead: 1, behind: 0 } });
    });

    for (const kind of ["rebase", "cherry-pick", "merge"] as const) {
      test(`detects a ${kind} stopped on a conflict and forbids discarding it`, async () => {
        const w = await setup({ ci: "none" });
        await repository(w);
        await git(w.workspace, "checkout", "-b", "feature");
        await writeFile(path.join(w.workspace, "f.txt"), "feature\n");
        await git(w.workspace, "commit", "-am", "feature change");
        const feature = (await git(w.workspace, "rev-parse", "HEAD")).out;
        await git(w.workspace, "checkout", "main");
        await writeFile(path.join(w.workspace, "f.txt"), "main\n");
        await git(w.workspace, "commit", "-am", "main change");
        if (kind === "rebase") { await git(w.workspace, "checkout", "feature"); await git(w.workspace, "rebase", "main"); }
        else if (kind === "cherry-pick") await git(w.workspace, "cherry-pick", feature);
        else await git(w.workspace, "merge", "feature");
        const { worktree } = await w.build();
        const operation = worktree.gitOperation as { kind: string; stoppedOn: string; warning: string };
        expect(operation.kind).toBe(kind);
        expect(operation.stoppedOn).toBe(feature);
        expect(operation.warning).toContain(`stopped on commit ${feature}`);
        expect(operation.warning).toContain("do not discard");
        expect(worktree.clean).toBe(false);
      });
    }
  });
});

describe("handover notes", () => {
  const add = (store: ConveyorStore, issueId: string, text: string, paths: string[] = []) =>
    store.notes().add(issueId, { kind: "decision", text, paths, author: "kaveh", stage: "implementation", runId: "run-1" }, "2026-10-03T10:00:00.000Z");

  test("AC-24.1 an item with notes carries one notes part with the count and the reading tool", async () => {
    const w = await setup({ ci: "none" });
    for (const text of ["a", "b", "c"]) add(w.store, "i1", text);
    const handover = await w.build();
    expect(handover.notes).toMatchObject({ count: 3, tool: "item.listNotes" });
    expect(JSON.stringify(handover).split("item.listNotes").length - 1).toBeGreaterThanOrEqual(1);
    expect(Object.keys(handover).filter((key) => key === "notes")).toHaveLength(1);
  });

  test("AC-24.2 one note gives count 1", async () => {
    const w = await setup({ ci: "none" });
    add(w.store, "i1", "only");
    expect((await w.build()).notes).toMatchObject({ count: 1, tool: "item.listNotes" });
  });

  test("AC-25.1 the handover never contains a note's text or paths", async () => {
    const w = await setup({ ci: "none" });
    add(w.store, "i1", "MARK-TEXT-9f1", ["src/MARK-PATH-9f1.ts"]);
    const serialised = JSON.stringify(await w.build());
    expect(serialised).not.toContain("MARK-TEXT-9f1");
    expect(serialised).not.toContain("MARK-PATH-9f1");
  });

  test("AC-26.1 without notes the handover has nothing about them", async () => {
    const w = await setup({ ci: "none" });
    const handover = await w.build();
    expect("notes" in handover).toBe(false);
    expect(JSON.stringify(handover)).not.toContain("listNotes");
  });

  test("AC-26.2 another item's notes do not appear", async () => {
    const w = await setup({ ci: "none" });
    w.store.upsertIssue({ id: "i2", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://x/8", title: "T", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    add(w.store, "i2", "elsewhere");
    const handover = await w.build();
    expect("notes" in handover).toBe(false);
  });
});

describe("handover gates", () => {
  const task = (id: string, extra: Record<string, unknown> = {}) => ({ id, task: "x", kind: "check", with: {}, ...extra });
  const plans = [{
    repositoryId: "repo",
    stages: [
      { id: "implementation", enterGate: [task("planReady", { task: "gate.function", gate: "plan.js#ready", with: { a: 1 } })], exitGate: [task("pushed"), task("todos", { task: "gate.function", gate: "todos.js#finished", with: { maxOpen: 3 } })] },
      { id: "review", exitGate: [task("other", { task: "gate.function", gate: "other.js#f", with: { n: 1 } })] },
      { id: "plain", exitGate: [task("pushed")] },
    ],
  }];

  test("the handover lists the stage's function gates with effective with", async () => {
    const w = await setup({ ci: "none", plans });
    const handover = await w.build();
    expect(handover.gates).toMatchObject({
      enter: [{ id: "planReady", gate: "plan.js#ready", with: { a: 1 } }],
      exit: [{ id: "todos", gate: "todos.js#finished", with: { maxOpen: 3 } }],
    });
    expect(JSON.stringify(handover.gates)).not.toContain("other.js");
    expect(JSON.stringify(handover.gates)).not.toContain('"pushed"');

    const plain = await buildHandover(w.deps, { runId: "r", stageId: "plain", agentId: "kaveh", kind: "producer", workspace: { path: w.workspace, branch: "conveyor/7" } });
    expect("gates" in plain).toBe(false);
    expect(plain.todos).toEqual(handover.todos);
  });
});
