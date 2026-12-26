import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { explainStop } from "../../src/core/stop-explanation";
import type { CommandActor } from "../../src/commands/bus";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { setSystemTime(); await world?.close(); world = null; });

const OWNER: CommandActor = { kind: "user", id: "owner", name: "owner", role: "superuser" };
const T0 = new Date("2026-12-26T12:00:00Z");
const minutes = (count: number) => new Date(T0.getTime() + count * 60_000);

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** The prompts the agent of `stage` was started with. */
const prompts = (w: DeliveryWorld, stage: string) => w.prompts.filter((entry) => entry.stage === stage).map((entry) => entry.prompt);

/** An item stopped in `stage` as a stop is journaled, with the Operator's explanation of it recorded. */
async function stopped(stage: string, options: Array<Record<string, unknown>>) {
  world = await deliveryWorld({ publicLifecycle: true });
  const w = world;
  w.store.setIssueProjection("issue", { stage, state: "blocked", warning: null });
  w.editLabelsOnGitHub(() => ["conveyor", `conveyor:${stage}`, "conveyor:blocked"]);
  w.store.setStageState({ issueId: "issue", stageId: stage, status: "blocked", feedbackCycle: 0, configHash: w.config.hash });
  w.store.beginStageTransition({ id: "s1", issueId: "issue", fromStage: stage, toStage: stage, kind: "stopped", sourceMutationId: null, detail: { reason: "The check failed.", requiredFixes: [], resultStatus: null } });
  w.store.completeStageTransition("s1");
  w.store.stopExplanations().record("issue", "s1", {
    whatHappened: "The builder stopped.", cause: "The build ran out of memory.", certainty: "likely", holdsUp: "Nothing finished is at risk.", whoActs: "You.",
    options: options as never,
  });
  const view = explainStop(w.store, "issue")!;
  const choose = (kind: string, note = "") => w.service.webSources().commands.dispatch("item.choose", { issueId: "issue", optionId: view.options.find((option) => option.kind === kind)!.id, note }, OWNER);
  return { w, view, choose };
}

const RETRY_NOW = { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "Once.", cost: "A run." };
const PAUSE = { label: "Pause the item", kind: "pause", recommended: false, cost: "Waits." };
const LATER = { label: "Wait a little", kind: "retry-later", delayMinutes: 30, recommended: false, cost: "Slower." };

describe("choosing an option of a stop, through the real service and a counting agent", () => {
  test("AC-39.2: retry now runs the stage again, and the agent gets the option's text and the note", async () => {
    const { w, view, choose } = await stopped("implementation", [RETRY_NOW, PAUSE]);
    await choose("retry-now", "Use the new token");
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
    expect(w.sourceLabels()).not.toContain("conveyor:blocked");
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    const [prompt] = prompts(w, "implementation");
    expect(prompt).toContain(view.options[0]!.action);
    expect(prompt).toContain("Use the new token");
  });

  test("AC-39.2: without a note the agent gets the option's text only", async () => {
    const { w, view, choose } = await stopped("implementation", [RETRY_NOW, PAUSE]);
    await choose("retry-now");
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    const [prompt] = prompts(w, "implementation");
    expect(prompt).toContain(view.options[0]!.action);
    expect(prompt).not.toContain("undefined");
  });

  test("AC-45.1: a return option moves the item to the earlier stage, whose agent gets the option and the note; review does not run", async () => {
    const { w, view, choose } = await stopped("review", [{ label: "Redo it", kind: "return", stage: "implementation", recommended: true, recommendedReason: "The build was wrong.", cost: "Redoes work." }, PAUSE]);
    await choose("return", "Redo the migration");
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
    expect(w.sourceLabels()).toContain("conveyor:implementation");
    expect(w.sourceLabels()).not.toContain("conveyor:review");
    expect(w.sourceLabels()).not.toContain("conveyor:blocked");
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    const [prompt] = prompts(w, "implementation");
    expect(prompt).toContain(view.options[0]!.action);
    expect(prompt).toContain("Redo the migration");
    expect(prompts(w, "review")).toEqual([]);
  });

  test("AC-47.1: an answer in the owner's own words retries the stage with that text as the note", async () => {
    const { w } = await stopped("implementation", [RETRY_NOW, PAUSE]);
    await w.service.webSources().commands.dispatch("item.answer", { issueId: "issue", text: "Try the smaller model" }, OWNER);
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    expect(prompts(w, "implementation")[0]).toContain("Try the smaller model");
  });

  test("AC-41.1 AC-42.1: a retry chosen for later starts no run before its time, then one run with the option and the note", async () => {
    setSystemTime(T0);
    const { w, view, choose } = await stopped("implementation", [RETRY_NOW, LATER, PAUSE]);
    await choose("retry-later", "Retry after the load drops");
    for (const at of [0, 29]) {
      setSystemTime(minutes(at));
      await w.service.runDueRetries();
      expect(w.prompts).toEqual([]);
      expect(w.store.getIssue("issue")).toMatchObject({ projectedState: "blocked" });
      expect(w.sourceLabels()).toContain("conveyor:blocked");
    }
    const waiting = explainStop(w.store, "issue")!;
    expect(waiting.whoActs).toContain("Nobody needs to act");
    expect(waiting.whoActs).toContain(minutes(30).toISOString());
    setSystemTime(minutes(31));
    await w.service.runDueRetries();
    expect(w.store.getIssue("issue")).toMatchObject({ projectedStage: "implementation", projectedState: "active" });
    expect(w.sourceLabels()).not.toContain("conveyor:blocked");
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    expect(prompts(w, "implementation")).toHaveLength(1);
    expect(prompts(w, "implementation")[0]).toContain(view.options[1]!.action);
    expect(prompts(w, "implementation")[0]).toContain("Retry after the load drops");
    // Once it ran, the item has no stop explanation and nothing waits.
    expect(explainStop(w.store, "issue")).toBeNull();
  });

  test("AC-43.1: a retry chosen for later runs at its time after the service was closed and reopened over the same database", async () => {
    setSystemTime(T0);
    const { w, choose } = await stopped("implementation", [RETRY_NOW, LATER, PAUSE]);
    await choose("retry-later", "After the restart");
    await w.restart();
    expect(w.prompts).toEqual([]);
    setSystemTime(minutes(10));
    await w.service.runDueRetries();
    expect(w.store.getIssue("issue")).toMatchObject({ projectedState: "blocked" });
    setSystemTime(minutes(31));
    await w.service.runDueRetries();
    expect(w.store.getIssue("issue")).toMatchObject({ projectedState: "active" });
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    expect(prompts(w, "implementation")).toHaveLength(1);
    expect(prompts(w, "implementation")[0]).toContain("After the restart");
  });

  test("AC-44.1: when the owner retried meanwhile, nothing happens at the scheduled time", async () => {
    setSystemTime(T0);
    const { w, choose } = await stopped("implementation", [RETRY_NOW, LATER, PAUSE]);
    await choose("retry-later");
    setSystemTime(minutes(10));
    await w.service.webSources().commands.dispatch("item.retry", { issueId: "issue", note: "By hand" }, OWNER);
    await until(() => prompts(w, "implementation").length > 0, "the implementation agent");
    const after = { prompts: w.prompts.length, writes: w.labelWrites.length, messages: w.store.listConversationMessages("issue").length };
    setSystemTime(minutes(31));
    await w.service.runDueRetries();
    await Bun.sleep(100);
    expect({ prompts: w.prompts.length, writes: w.labelWrites.length, messages: w.store.listConversationMessages("issue").length }).toEqual(after);
    expect(w.store.stopExplanations().nextRunAt()).toBeNull();
  });

  test("AC-44.3: a paused item is not retried at the scheduled time", async () => {
    setSystemTime(T0);
    const { w, choose } = await stopped("implementation", [RETRY_NOW, LATER, PAUSE]);
    await choose("retry-later");
    setSystemTime(minutes(5));
    await w.service.pauseIssue("issue", "owner");
    setSystemTime(minutes(31));
    await w.service.runDueRetries();
    await Bun.sleep(100);
    expect(w.prompts).toEqual([]);
    expect(w.store.getIssue("issue")).toMatchObject({ projectedState: "paused" });
  });

  test("AC-47.2: blank, whitespace-only and over-long own-words text is refused and changes nothing", async () => {
    const { w } = await stopped("implementation", [RETRY_NOW, PAUSE]);
    const before = { labels: w.sourceLabels(), messages: w.store.listConversationMessages("issue").length, state: w.store.getIssue("issue")!.projectedState };
    for (const text of ["", "   ", "x".repeat(4_001)]) {
      await expect(w.service.webSources().commands.dispatch("item.answer", { issueId: "issue", text }, OWNER)).rejects.toThrow();
    }
    expect({ labels: w.sourceLabels(), messages: w.store.listConversationMessages("issue").length, state: w.store.getIssue("issue")!.projectedState }).toEqual(before);
    expect(w.prompts).toEqual([]);
  });
});
