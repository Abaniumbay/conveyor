import { afterEach, describe, expect, test } from "bun:test";

import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

const worlds: RecoveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((world) => world.close())); });

const DECIDE = { questions: true, dependencyUpdates: "none" as "none" | "patch" | "minor", minPackageAgeMs: 259_200_000 };
async function make(decide: typeof DECIDE | "absent" = DECIDE): Promise<RecoveryWorld> {
  const world = await recoveryWorld({ recovery: { enabled: true, windowMs: 1_500, ...(decide === "absent" ? {} : { decide }) } });
  worlds.push(world);
  return world;
}

type Attempted = { ok: true; value: unknown } | { ok: false; error: string };
const errorOf = (result: Attempted | undefined): string => (result && !result.ok ? result.error : "");

/** Seeds a stopped item with an open question, runs the Operator body against it and waits for the run to end. */
async function decide(w: RecoveryWorld, options: { options?: string[]; author?: string; prepare?: () => void } = {}, body: (context: { questionId: string; attempt: (tool: string, input: Record<string, unknown>) => Promise<Attempted> }) => Promise<void>) {
  w.seed("item", 1, { body: "Nothing in this text names a track.", ...(options.author ? { author: options.author } : {}) });
  const question = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Which release track?", reason: "r", options: options.options ?? ["stable", "beta"] });
  w.setBody(async ({ attempt }) => { await body({ questionId: question.id, attempt: attempt as never }); });
  w.stop("stop-1", "item", "Waiting for an answer");
  await w.settle();
  await w.service.answerFollowUpsSettled();
  return question;
}

describe("the Operator answers questions for the owner", () => {
  test("an option and a reason answer the question as the Operator, and the item continues", async () => {
    const w = await make();
    let result: Attempted | undefined;
    const question = await decide(w, {}, async ({ questionId, attempt }) => {
      result = await attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "The plan names the beta track" });
    });
    expect(result?.ok).toBe(true);
    const stored = w.store.getQuestion(question.id)!;
    expect(stored).toMatchObject({ status: "answered" });
    expect((stored.answer as { answer: string }).answer).toBe("beta");
    expect(stored.answerSource).toStartWith("scheduled-operator:");
    const message = w.store.listConversationMessages("item").find((entry) => entry.message.includes("The plan names the beta track"))!;
    expect(message).toMatchObject({ actorType: "conveyor", actorTitle: "Conveyor Operator" });
    expect(message.message).toContain("beta");
    expect(w.store.getIssue("item")).toMatchObject({ projectedState: "active" });
    expect(w.store.operatorDecisions().list()).toMatchObject([{ kind: "answer", ref: question.id, choice: "beta", reason: "The plan names the beta track", subject: "Which release track?" }]);
  });

  test("an answer whose source mirror is still pending is listed as a decision", async () => {
    const w = await make();
    let result: Attempted | undefined;
    const question = await decide(w, {}, async ({ questionId, attempt }) => {
      w.service.answerRetryDelayMs = 0;
      w.github.addComment = async () => { throw new Error("source unavailable"); };
      result = await attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "The plan names the beta track" });
    });
    expect(result?.ok).toBe(false);
    expect(w.store.getQuestion(question.id)).toMatchObject({ answerSource: expect.stringMatching(/^scheduled-operator:/) });
    expect(w.store.operatorDecisions().list()).toMatchObject([{ kind: "answer", ref: question.id, choice: "beta" }]);
  });

  test("a question without options is answered only from a quote", async () => {
    const w = await make();
    let result: Attempted | undefined;
    const question = await decide(w, { options: [] }, async ({ questionId, attempt }) => {
      result = await attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "I think so" });
    });
    expect(errorOf(result)).toContain("unambiguous quote");
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open", answer: null });
  });

  test("an answer that is not an option, or has a blank reason, is refused and the question stays open", async () => {
    const w = await make();
    const results: Attempted[] = [];
    const question = await decide(w, {}, async ({ questionId, attempt }) => {
      results.push(await attempt("operator.answerItemQuestion", { questionId, answer: "gamma", reason: "Because" }));
      results.push(await attempt("operator.answerItemQuestion", { questionId, answer: "stable", reason: "   " }));
    });
    expect(errorOf(results[0])).toContain("stable, beta");
    expect(errorOf(results[1])).toContain("reason is required");
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open", answer: null });
    expect(w.store.listConversationMessages("item").filter((message) => message.message.includes("Accepted answer"))).toEqual([]);
    expect(w.comments).toEqual([]);
    expect(w.store.operatorDecisions().list()).toEqual([]);
  });

  test("an option answer is refused unless the owner turned questions on", async () => {
    const off: Array<typeof DECIDE | "absent"> = ["absent", { ...DECIDE, questions: false }, { ...DECIDE, questions: false, dependencyUpdates: "minor" }];
    for (const setting of off) {
      const w = await make(setting);
      let result: Attempted | undefined;
      const question = await decide(w, {}, async ({ questionId, attempt }) => {
        result = await attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "The plan names beta" });
      });
      expect(errorOf(result)).toContain("option answers are not enabled");
      expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open", answer: null });
    }
  });

  test("a question answered or withdrawn since the Operator read it is refused and keeps its record", async () => {
    const w = await make();
    const results: Attempted[] = [];
    w.seed("item", 1, { body: "Nothing here." });
    const answered = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Which release track?", reason: "r", options: ["stable", "beta"] });
    w.setBody(async ({ attempt }) => {
      await w.service.answerQuestion(answered.id, "stable", "web");
      results.push(await attempt("operator.answerItemQuestion", { questionId: answered.id, answer: "beta", reason: "The plan names beta" }));
      const withdrawn = w.store.openQuestion({ issueId: "item", runId: null, prompt: "Second?", reason: "r", options: ["stable", "beta"] });
      w.store.sqlite().query("UPDATE questions SET status = 'withdrawn' WHERE id = ?").run(withdrawn.id);
      results.push(await attempt("operator.answerItemQuestion", { questionId: withdrawn.id, answer: "beta", reason: "The plan names beta" }));
    });
    w.stop("stop-1", "item", "Waiting for an answer");
    await w.settle();
    expect(results.map((result) => errorOf(result))).toEqual([expect.stringContaining("already been answered"), expect.stringContaining("no longer open")]);
    expect(w.store.getQuestion(answered.id)).toMatchObject({ status: "answered", answerSource: "web" });
    expect(w.store.listConversationMessages("item").some((message) => message.message.includes("Scheduled Operator question answer"))).toBe(false);
  });

  test("Conveyor reads the author's permission from the code host, and refuses when it is lower or cannot be read", async () => {
    const w = await make();
    const results: Attempted[] = [];
    const question = await decide(w, { author: "outsider" }, async ({ questionId, attempt }) => {
      const call = () => attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "The author is a maintainer, so beta" });
      w.access.permission = "read"; results.push(await call());
      w.access.permission = "none"; results.push(await call());
      w.access.error = new Error("code host down"); results.push(await call());
      expect(w.store.getQuestion(questionId)).toMatchObject({ status: "open" });
      w.access.error = null; w.access.permission = "write"; results.push(await call());
    });
    expect(results.map(errorOf).slice(0, 2).every((message) => message.includes("no write access"))).toBe(true);
    expect(errorOf(results[2])).toContain("could not be verified");
    expect(results[3]?.ok).toBe(true);
    expect(w.access.lookups).toContain("outsider");
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "answered" });
  });
});

describe("the Operator hands questions over as the owner's", () => {
  test("a category and a recommended option keep the question open and stored for the owner", async () => {
    const w = await make();
    let result: Attempted | undefined;
    const question = await decide(w, { options: ["drop-table", "keep-table"] }, async ({ questionId, attempt }) => {
      result = await attempt("operator.handQuestionToOwner", { questionId, category: "deleting data", recommended: "keep-table", reason: "Dropping the table loses rows" });
    });
    expect(result?.ok).toBe(true);
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open", answer: null });
    expect(w.store.operatorDecisions().getHandover(question.id)).toMatchObject({ category: "deleting data", recommended: "keep-table", reason: "Dropping the table loses rows" });
    expect(w.store.operatorDecisions().list()).toEqual([]);
  });

  test("only the named categories and a real option on an open question are accepted", async () => {
    const w = await make();
    const results: Attempted[] = [];
    const question = await decide(w, { options: ["drop-table", "keep-table"] }, async ({ questionId, attempt }) => {
      results.push(await attempt("operator.handQuestionToOwner", { questionId, category: "other", recommended: "keep-table", reason: "r" }));
      results.push(await attempt("operator.handQuestionToOwner", { questionId, category: "secrets and access", recommended: "nonsense", reason: "r" }));
      results.push(await attempt("operator.handQuestionToOwner", { questionId: "missing", category: "spending money", recommended: "keep-table", reason: "r" }));
    });
    expect(results.every((result) => !result.ok)).toBe(true);
    expect(w.store.operatorDecisions().getHandover(question.id)).toBeNull();
    expect(w.store.getQuestion(question.id)).toMatchObject({ status: "open" });
  });
});

const OWNER = { kind: "user" as const, id: "owner-1", name: "owner", role: "superuser" as const };

describe("the owner changes what the Operator decided", () => {
  test("another option replaces the answer as the owner's, and the item goes back to the stage that asked", async () => {
    const w = await make();
    const question = await decide(w, {}, async ({ questionId, attempt }) => {
      expect((await attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "The plan names beta" })).ok).toBe(true);
    });
    const [decision] = w.store.operatorDecisions().list();
    expect(decision).toMatchObject({ state: "decided", stageId: "implementation" });
    w.store.setIssueProjection("item", { stage: "review", state: "active", warning: null });
    const before = w.store.events().latestSeq();
    await w.service.commands.dispatch("decision.change", { decisionId: decision!.id, answer: "stable" }, OWNER);
    const stored = w.store.getQuestion(question.id)!;
    expect((stored.answer as { answer: string }).answer).toBe("stable");
    expect(stored.answerSource).toBe("owner");
    expect(w.store.operatorDecisions().get(decision!.id)).toMatchObject({ state: "changed" });
    expect(w.store.getIssue("item")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
    expect(w.store.events().read({ afterSeq: before }).map((event) => event.type)).toEqual(expect.arrayContaining(["operator.decisionCorrected", "item.requeued"]));
    expect(w.store.listConversationMessages("item").some((message) => message.actorName === "owner" && message.message.includes("Changed answer:** stable"))).toBe(true);
    // A decision is corrected once, and only to one of the question's options.
    await expect(w.service.commands.dispatch("decision.change", { decisionId: decision!.id, answer: "beta" }, OWNER)).rejects.toThrow("already changed");
  });

  test("a non-option is refused, and a merged item can neither be changed nor have its approval withdrawn", async () => {
    const w = await make();
    await decide(w, {}, async ({ questionId, attempt }) => {
      await attempt("operator.answerItemQuestion", { questionId, answer: "beta", reason: "The plan names beta" });
    });
    const [decision] = w.store.operatorDecisions().list();
    await expect(w.service.commands.dispatch("decision.change", { decisionId: decision!.id, answer: "gamma" }, OWNER)).rejects.toThrow("stable, beta");
    w.store.upsertPullRequest({ issueId: "item", id: "pr-1", number: 5, url: "https://example.com/pull/5", state: "merged", mergedAt: "2027-01-01T00:00:00Z" });
    await expect(w.service.commands.dispatch("decision.change", { decisionId: decision!.id, answer: "stable" }, OWNER)).rejects.toThrow("merged");
    await expect(w.service.commands.dispatch("decision.withdraw", { decisionId: decision!.id }, OWNER)).rejects.toThrow();
    expect(w.store.operatorDecisions().get(decision!.id)).toMatchObject({ state: "decided", choice: "beta" });
  });
});
