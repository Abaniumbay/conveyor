import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import type { CommandActor } from "../../src/commands/bus";
import { until as waitUntil } from "../support/wait";
import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

let world: RecoveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const OWNER: CommandActor = { kind: "user", id: "acct-1", name: "admin", role: "superuser" };
const TOOLS = ["operator.getOpenCauses", "operator.groupByCause"];
const CAUSE = "Network cannot reach the README host";

async function make() {
  world = await recoveryWorld({ recovery: false });
  return world;
}

type Leasing = { steeringMcpLease(runId: string, workspace: string, tools: string[], options?: { stopExplanation?: { itemId: string; stopId: string } }): Promise<{ configuration: { args: string[] } }> };

/** A steering grant of an owner-started run (or, with `stopExplanation`, of a run bound to one item) and a caller for its tools. */
async function grant(w: RecoveryWorld, runId: string, options?: { stopExplanation: { itemId: string; stopId: string } }) {
  w.store.createRun({ id: runId, issueId: null, stageId: "steering", attempt: 1, kind: "steering", status: "running", configHash: w.config.hash, startedAt: new Date().toISOString() });
  const lease = await (w.service as unknown as Leasing).steeringMcpLease(runId, w.root, TOOLS, options);
  const token = (JSON.parse(await readFile(lease.configuration.args.at(-1)!, "utf8")) as { control: { token: string } }).control.token;
  return (tool: string, input: Record<string, unknown>) => w.service.handleMcp({ tool, input }, token);
}

/** An item with an open question. */
function ask(w: RecoveryWorld, id: string, number: number, options: { repository?: string; options?: string[]; allowFreeText?: boolean } = {}) {
  w.seed(id, number, { ...(options.repository ? { repository: options.repository } : {}) });
  w.store.setIssueProjection(id, { stage: "implementation", state: "needs-input", warning: null });
  return w.store.openQuestion({ issueId: id, runId: null, prompt: "Which release track?", reason: "r", options: options.options ?? ["stable", "beta"], ...(options.allowFreeText ? { allowFreeText: true } : {}) });
}

describe("the Operator groups questions and stops", () => {
  test("the Operator reads open questions and stops across repositories and groups them under one cause", async () => {
    const w = await make();
    w.seed("a", 1);
    w.seed("b", 2, { repository: "tracker" });
    w.stop("stop-a", "a", "README unreadable");
    w.stop("stop-b", "b", "README unreadable");
    ask(w, "c", 3);
    const call = await grant(w, "run-1");

    const read = await call("operator.getOpenCauses", {}) as { items: Array<{ itemId: string; repositoryId: string; kind: string; reason: string | null; prompt?: string }> };
    expect(read.items.map((item) => [item.itemId, item.repositoryId, item.kind])).toEqual([["a", "repo", "stop"], ["b", "tracker", "stop"], ["c", "repo", "question"]]);
    expect(read.items[0]!.reason).toContain("README unreadable");
    expect(read.items[2]!.prompt).toBe("Which release track?");

    const grouped = await call("operator.groupByCause", { cause: CAUSE, itemIds: ["a", "b", "c"] }) as { groupId: string; cause: string };
    expect(grouped.cause).toBe(CAUSE);
    const groups = w.store.operatorGroups().list();
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members.map((member) => [member.issueId, member.kind])).toEqual([["a", "stop"], ["b", "stop"], ["c", "question"]]);

    w.seed("d", 4);
    w.stop("stop-d", "d", "README unreadable");
    await call("operator.groupByCause", { cause: CAUSE, itemIds: ["d"], groupId: grouped.groupId });
    expect(w.store.operatorGroups().list()).toHaveLength(1);
    expect(w.store.operatorGroups().list()[0]!.members).toHaveLength(4);
    expect((await call("operator.getOpenCauses", {}) as { groups: Array<{ itemIds: string[] }> }).groups[0]!.itemIds).toEqual(["a", "b", "c", "d"]);
  });

  test("refuses to group an item with nothing open, a paused item and runs bound to one item", async () => {
    const w = await make();
    w.seed("a", 1);
    w.stop("stop-a", "a");
    w.seed("e", 5);
    w.stop("stop-e", "e");
    w.seed("d", 4);
    w.store.setIssueProjection("d", { stage: "implementation", state: "active", warning: null });
    w.seed("p", 6, { repository: "tracker" });
    w.stop("stop-p", "p");
    w.store.pauseRepository("tracker", "maintenance", "admin");
    const call = await grant(w, "run-1");

    await expect(call("operator.groupByCause", { cause: CAUSE, itemIds: ["a", "d"] })).rejects.toThrow("Item d has no open question or stop; nothing was grouped.");
    expect(w.store.operatorGroups().list()).toEqual([]);
    await expect(call("operator.groupByCause", { cause: CAUSE, itemIds: ["a", "p"] })).rejects.toThrow("Item p is in a paused repository; nothing was grouped.");
    expect(w.store.operatorGroups().list()).toEqual([]);

    const bound = await grant(w, "run-2", { stopExplanation: { itemId: "a", stopId: "stop-a" } });
    await expect(bound("operator.groupByCause", { cause: CAUSE, itemIds: ["a", "e"] })).rejects.toThrow("owner-started or scheduled steering run");
    expect(w.store.operatorGroups().list()).toEqual([]);

    await call("operator.groupByCause", { cause: CAUSE, itemIds: ["a", "e"] });
    expect(w.store.operatorGroups().list()[0]!.members.map((member) => member.issueId)).toEqual(["a", "e"]);
  });
});

describe("the owner answers and retries a group", () => {
  const group = (w: RecoveryWorld, itemIds: string[]) => w.store.operatorGroups().join({ cause: CAUSE, issueIds: itemIds, at: new Date().toISOString(), id: () => "g1" }).group.id;

  test("one answer to a group answers every question and the items continue", async () => {
    const w = await make();
    const q1 = ask(w, "q1", 1);
    const q2 = ask(w, "q2", 2, { repository: "tracker" });
    const groupId = group(w, ["q1", "q2"]);
    const outcome = await w.service.commands.dispatch("group.answer", { groupId, answer: "beta" }, OWNER);
    await w.service.answerFollowUpsSettled();
    expect(outcome.result.results.map((result) => [result.itemId, result.status])).toEqual([["q1", "answered"], ["q2", "answered"]]);
    for (const question of [q1, q2]) expect(w.store.getQuestion(question.id)).toMatchObject({ status: "answered", answer: { answer: "beta" }, answerSource: "admin" });
    for (const id of ["q1", "q2"]) expect(w.store.getIssue(id)).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
  });

  test("a question the answer does not fit stays open and is named in the result", async () => {
    const w = await make();
    const q1 = ask(w, "q1", 1);
    const q2 = ask(w, "q2", 2, { options: ["lts"] });
    const q3 = ask(w, "q3", 3, { repository: "tracker", options: ["beta"] });
    const groupId = group(w, ["q1", "q2", "q3"]);
    w.store.pauseRepository("tracker", "maintenance", "admin");

    const first = await w.service.commands.dispatch("group.answer", { groupId, answer: "beta" }, OWNER);
    expect(first.result.results.map((result) => [result.itemId, result.status])).toEqual([["q1", "answered"], ["q2", "open"], ["q3", "open"]]);
    expect(first.result.results[1]!.message).toContain("not one of this question's options");
    expect(first.result.results[2]!.message).toContain("paused");
    expect(w.store.getQuestion(q1.id)!.status).toBe("answered");
    expect(w.store.getQuestion(q2.id)).toMatchObject({ status: "open", answer: null });
    expect(w.store.getQuestion(q3.id)!.status).toBe("open");

    const second = await w.service.commands.dispatch("group.answer", { groupId, answer: "lts" }, OWNER);
    expect(second.result.results.map((result) => [result.itemId, result.status])).toEqual([["q1", "skipped"], ["q2", "answered"], ["q3", "open"]]);
    expect(w.store.getQuestion(q1.id)!.answer).toEqual({ answer: "beta" });
  });

  test("retrying a group retries every stop once and shows each result", async () => {
    const w = await make();
    for (const [id, number, repository] of [["a", 1, "repo"], ["b", 2, "tracker"], ["c", 3, "repo"]] as const) {
      w.seed(id, number, { repository });
      w.stop(`stop-${id}`, id);
    }
    const groupId = group(w, ["a", "b", "c"]);
    // c got a newer stop after it was grouped.
    w.stop("stop-c-newer", "c", "Another reason");
    const first = await w.service.commands.dispatch("group.retry", { groupId, note: "README is readable again" }, OWNER);
    expect(first.result.results.map((result) => [result.itemId, result.status])).toEqual([["a", expect.stringMatching(/started|queued/)], ["b", expect.stringMatching(/started|queued/)], ["c", "moved-on"]]);
    expect(first.result.results[0]!.stageId).toBe("implementation");
    const retriesOf = (id: string) => w.store.listConversationMessages(id).filter((message) => message.message.includes("README is readable again")).length;
    expect([retriesOf("a"), retriesOf("b"), retriesOf("c")]).toEqual([1, 1, 0]);
    expect(w.store.getIssue("c")!.projectedState).toBe("blocked");

    const second = await w.service.commands.dispatch("group.retry", { groupId, note: "README is readable again" }, OWNER);
    expect(second.result.results.map((result) => result.status).every((status) => status === "moved-on" || status === "skipped")).toBe(true);
    expect([retriesOf("a"), retriesOf("b"), retriesOf("c")]).toEqual([1, 1, 0]);
  });

  test("a group retry skips paused items and items a person is handling", async () => {
    const w = await make();
    w.seed("ok", 1);
    w.seed("paused-item", 2, { labels: ["conveyor", "conveyor:implementation", "conveyor:blocked", "conveyor:paused"] });
    w.seed("paused-repo", 3, { repository: "tracker" });
    w.seed("busy", 4);
    for (const id of ["ok", "paused-item", "paused-repo", "busy"]) w.stop(`stop-${id}`, id);
    const groupId = group(w, ["ok", "paused-item", "paused-repo", "busy"]);
    w.store.pauseRepository("tracker", "maintenance", "admin");
    const gate = Promise.withResolvers<void>();
    w.gates.getIssue = gate.promise;
    w.gates.only = 4;
    const manual = w.service.retryIssue("busy", "person retries", "maintainer");
    await waitUntil(() => w.gates.arrivals > 0);
    const outcome = await w.service.commands.dispatch("group.retry", { groupId, note: "again" }, OWNER);
    gate.resolve();
    await manual.catch(() => undefined);
    const byItem = Object.fromEntries(outcome.result.results.map((result) => [result.itemId, result]));
    expect(byItem["ok"]!.status).toMatch(/started|queued/);
    expect(byItem["paused-item"]).toMatchObject({ status: "skipped" });
    expect(byItem["paused-item"]!.message).toContain("paused");
    expect(byItem["paused-repo"]!.message).toContain("paused repository");
    expect(byItem["busy"]!.message).toContain("person handling it");
    expect(w.labelWrites.map((write) => write.number).filter((number) => number === 2 || number === 3)).toEqual([]);
  });
});
