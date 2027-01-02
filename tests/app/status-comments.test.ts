import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { LiveIssueStatus } from "../../src/app/dashboard-sources";
import { displayName } from "../../src/config/stage-name";
import { StatusCommentWriter } from "../../src/app/status-comments";
import { explainStop, fallbackSentence } from "../../src/core/stop-explanation";
import { ConveyorStore } from "../../src/db/store";
import { afterReactions } from "../support/wait";

const directories: string[] = [];
const stores: ConveyorStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

interface Upsert { address: string; issueNumber: number; markdown: string; knownCommentId: number | undefined }

async function writer(options: { labels?: string[]; upsert?: (call: Upsert) => Promise<number>; status?: LiveIssueStatus | null; stopReason?: string } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-status-comments-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  stores.push(store);
  store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/app", folder: root, configHash: "h" });
  const issue = (title: string) => store.upsertIssue({
    id: "issue", repositoryId: "app", sourceNumber: 1, sourceUrl: "https://example.com/1", title, body: "",
    sourceState: "open", labels: options.labels ?? ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  issue("Add search");
  store.setIssueProjection("issue", { stage: "build", state: "active", warning: null });
  const upserts: Upsert[] = [];
  const refreshed: string[] = [];
  const comments = new StatusCommentWriter({
    config: { labels: { enrollment: "conveyor" }, repositories: { app: { source: "github", address: "owner/app" } } },
    store,
    source: () => ({
      async upsertStatusComment(address, issueNumber, markdown, knownCommentId) {
        const call = { address, issueNumber, markdown, knownCommentId };
        upserts.push(call);
        return options.upsert ? options.upsert(call) : 42;
      },
    }),
    refreshChangeHead: async (stored) => { refreshed.push(stored.id); },
    criteria: () => [{ text: "Search finds issues by title", approved: true }],
    status: () => options.status ?? null,
    stageName: (_repositoryId, stageId) => ({ review: "Code review" } as Record<string, string>)[stageId] ?? displayName(stageId),
    stopReason: () => options.stopReason ?? null,
    stopExplanation: (issueId) => explainStop(store, issueId),
  });
  return { comments, store, upserts, refreshed, retitle: issue };
}

describe("status comments", () => {
  test("an enrolled item's comment shows its stage, state and criteria, read after the live change head", async () => {
    const { comments, upserts, refreshed } = await writer();
    await comments.update("issue");
    expect(refreshed).toEqual(["issue"]);
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.address).toBe("owner/app");
    expect(upserts[0]!.issueNumber).toBe(1);
    expect(upserts[0]!.knownCommentId).toBeUndefined();
    expect(upserts[0]!.markdown).toContain("Build");
    expect(upserts[0]!.markdown).toContain("Search finds issues by title");
  });

  test("the status comment names the stage by the board name", async () => {
    for (const [stage, name] of [["ci-gate", "CI Gate"], ["review", "Code review"]] as const) {
      const { comments, upserts, store } = await writer();
      store.setIssueProjection("issue", { stage, state: "active", warning: null });
      store.setStageState({ issueId: "issue", stageId: stage, status: "running", feedbackCycle: 0, configHash: "h" });
      await comments.update("issue");
      const markdown = upserts[0]!.markdown;
      expect(markdown).toContain(`Stage: ${name} `);
      expect(markdown).toContain(`${name} · running`);
      expect(markdown).not.toContain("ci-gate");
      expect(markdown).not.toContain("Ci Gate");
      expect(markdown).not.toContain("Stage: review");
    }
  });

  test("unchanged content is not written again", async () => {
    const { comments, upserts } = await writer();
    await comments.update("issue");
    await comments.update("issue");
    expect(upserts).toHaveLength(1);
  });

  test("changed content goes straight to the comment written last time", async () => {
    const { comments, upserts, retitle } = await writer();
    await comments.update("issue");
    retitle("Add full-text search");
    await comments.update("issue");
    expect(upserts).toHaveLength(2);
    expect(upserts[1]!.knownCommentId).toBe(42);
  });

  test("an item without Conveyor's label gets no comment", async () => {
    const { comments, upserts } = await writer({ labels: ["bug"] });
    await comments.update("issue");
    expect(upserts).toEqual([]);
  });

  test("a paused repository gets no comment", async () => {
    const { comments, store, upserts } = await writer();
    store.pauseRepository("app", "owner", null);
    await comments.update("issue");
    expect(upserts).toEqual([]);
  });

  test("a waiting item shows why it waits", async () => {
    const { comments, upserts } = await writer({ status: { kind: "waiting", reason: "Waiting for CI", since: "2026-01-01T00:00:00Z", nextCheckAt: null, deadline: null } });
    await comments.update("issue");
    expect(upserts[0]!.markdown).toContain("Waiting · Waiting for CI");
  });

  test("a stopped item shows its recorded stop reason", async () => {
    const { comments, store, upserts } = await writer({ stopReason: "The review found a blocking problem." });
    store.setIssueProjection("issue", { stage: "build", state: "blocked", warning: null });
    await comments.update("issue");
    expect(upserts[0]!.markdown).toContain("The review found a blocking problem.");
  });

  /** The writer with a blocked item whose current stop was recorded with `reason`. */
  async function stopped(reason: string, record: boolean) {
    const w = await writer({ stopReason: reason });
    w.store.setIssueProjection("issue", { stage: "build", state: "blocked", warning: null });
    w.store.beginStageTransition({ id: "stop-1", issueId: "issue", fromStage: "build", toStage: "build", kind: "stopped", sourceMutationId: null, detail: { reason, requiredFixes: [], resultStatus: "blocked" } });
    w.store.completeStageTransition("stop-1");
    if (record) {
      w.store.upsertIssue({ id: "dep", repositoryId: "app", sourceNumber: 2, sourceUrl: "https://example.com/2", title: "Build search UI", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      w.store.upsertIssue({ id: "dep2", repositoryId: "app", sourceNumber: 3, sourceUrl: "https://example.com/3", title: "Add export", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      w.store.replaceRelationships("dep", null, ["issue"]);
      w.store.replaceRelationships("dep2", null, ["issue"]);
      w.store.stopExplanations().record("issue", "stop-1", {
        whatHappened: "The builder stopped before finishing.", cause: "The build ran out of memory.", certainty: "likely", holdsUp: "Nothing finished is at risk.",
        whoActs: "You: pick an option below.",
        options: [
          { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "The limit was hit only once.", cost: "Uses another run; <b>risk</b>." },
          { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
        ],
      });
    }
    return w;
  }

  test("AC-3.1: a stopped item's comment shows the five parts and each option, escaped", async () => {
    const { comments, upserts } = await stopped("The review found a blocking problem.", true);
    await comments.update("issue");
    const markdown = upserts[0]!.markdown;
    for (const text of ["The builder stopped before finishing.", "The Operator says this is likely: The build ran out of memory.", "Nothing finished is at risk.", "Build search UI", "Add export",
      "You: pick an option below.", "Run it again", "Pause the item", "recommended", "The limit was hit only once.", "Runs the build stage again", "Pauses the item", "Nothing moves until you resume it."]) {
      expect(markdown).toContain(text.replace("build stage", "build stage"));
    }
    expect(markdown).toContain("&lt;b&gt;risk&lt;/b&gt;");
    expect(markdown).not.toContain("<b>risk</b>");
  });

  test("AC-4.1: the full technical reason is collapsed below the explanation, every line whole", async () => {
    const reason = `${"x".repeat(400)}\nsecond line of the log\nA \`backtick\` line`;
    const { comments, upserts } = await stopped(reason, true);
    await comments.update("issue");
    const markdown = upserts[0]!.markdown;
    const open = markdown.indexOf("<details>");
    expect(open).toBeGreaterThan(markdown.lastIndexOf("Pause the item"));
    expect(markdown.slice(open)).toContain("<summary>Technical reason</summary>");
    expect(markdown.slice(open)).not.toContain("<details open");
    for (const line of reason.split("\n")) expect(markdown.slice(open)).toContain(line);
    expect(markdown.slice(0, open)).not.toContain("second line of the log");
    expect(markdown.slice(0, open)).toContain("The builder stopped before finishing.");
  });

  test("AC-4.2: without a recorded explanation the reason is collapsed below the fallback sentence", async () => {
    const { comments, upserts } = await stopped("The review found a blocking problem.", false);
    await comments.update("issue");
    const markdown = upserts[0]!.markdown;
    const open = markdown.indexOf("<details>");
    expect(open).toBeGreaterThan(0);
    expect(markdown.slice(open)).toContain("The review found a blocking problem.");
    expect(markdown.slice(0, open)).not.toContain("The review found a blocking problem.");
    expect(markdown.slice(0, open)).toContain(fallbackSentence("blocked"));
  });

  test("AC-31.1: the comment says nothing waits when no open item depends on the stopped item", async () => {
    const { comments, upserts, store } = await stopped("reason", true);
    store.replaceRelationships("dep", null, []);
    store.replaceRelationships("dep2", null, []);
    await comments.update("issue");
    expect(upserts[0]!.markdown).toContain("Nothing waits for it.");
  });

  test("AC-31.1: the comment says nothing waits when the only item that depends on the stopped item is closed", async () => {
    const { comments, upserts, store } = await stopped("reason", true);
    store.replaceRelationships("dep2", null, []);
    store.upsertIssue({ id: "dep", repositoryId: "app", sourceNumber: 2, sourceUrl: "https://example.com/2", title: "Build search UI", body: "", sourceState: "closed", labels: ["conveyor"], sourceUpdatedAt: "2026-01-02T00:00:00Z" });
    await comments.update("issue");
    expect(upserts[0]!.markdown).toContain("Nothing waits for it.");
    expect(upserts[0]!.markdown).not.toContain("Build search UI");
  });

  test("writes for one item run one after another, and a failed write is recorded and retried", async () => {
    let release: () => void = () => {};
    const first = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const { comments, store, upserts, retitle } = await writer({
      upsert: async () => {
        calls += 1;
        if (calls === 1) { await first; throw new Error("GitHub is unavailable"); }
        return 42;
      },
    });
    const failing = comments.update("issue");
    retitle("Add full-text search");
    const next = comments.update("issue");
    while (upserts.length === 0) await Bun.sleep(1);
    await afterReactions();
    expect(upserts).toHaveLength(1);
    expect(comments.busy).toBe(true);
    release();
    await expect(failing).rejects.toThrow("GitHub is unavailable");
    await next;
    expect(upserts).toHaveLength(2);
    expect(comments.busy).toBe(false);
    expect(store.getLatestSourceMutationByKeyPrefix("status:issue:")?.status).toBe("succeeded");
  });
});
