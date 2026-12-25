// The review baseline through the real service: which commit a review is told it starts from, and when that moves.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";

import { deliveryWorld, git, type DeliveryWorld, type HookEvent, type ReviewPlan } from "../support/delivery-world";

const worlds: DeliveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((w) => w.close())); });

/** What Conveyor itself tells a review about its scope: the statement in the handover, not the instructions file that follows it. */
const scopeStatement = (prompt: string): string => JSON.parse(/"statement": ("(?:[^"\\]|\\.)*")/.exec(prompt)![1]!) as string;
const reviewPrompts = (w: DeliveryWorld) => w.prompts.filter((entry) => entry.stage === "review").map((entry) => scopeStatement(entry.prompt));
const rangeOf = (prompt: string) => /from commit ([0-9a-f]{40}) to commit ([0-9a-f]{40})/.exec(prompt)?.slice(1, 3) ?? null;
const SENT_BACK: ReviewPlan = { approve: false };

/** A world whose first review sends the item back (it approves nothing) and records the head each review started at. */
async function twoReviews(options: Parameters<typeof deliveryWorld>[0] = {}, starts: string[] = []) {
  const w = await deliveryWorld({
    pushOnReturn: true,
    review: ({ count }) => count === 1 ? SENT_BACK : undefined,
    ...options,
    onAgent: async (event) => { if (event.stage === "review") starts.push(event.host.headSha); await options.onAgent?.(event); },
  });
  worlds.push(w);
  return { w, starts };
}

describe("the first review", () => {
  test("AC-1.1: the prompt scopes the review to the entire change against the base branch, with no range", async () => {
    const { w } = await twoReviews();
    await w.drive();
    const [first] = reviewPrompts(w);
    expect(first).toContain("Review the entire item change relative to the base branch main");
    expect(rangeOf(first!)).toBeNull();
    expect(first).not.toContain("from commit");
    expect(first).not.toMatch(/previous review head/);
  });
});

describe("the next review", () => {
  test("AC-3.1 and AC-10.1: after a review that completed with no findings the range runs from its head to the head the next one starts at", async () => {
    const { w, starts } = await twoReviews();
    await w.drive();
    expect(starts).toHaveLength(2);
    expect(starts[1]).not.toBe(starts[0]);
    expect(rangeOf(reviewPrompts(w)[1]!)).toEqual([starts[0]!, starts[1]!]);
  });

  test("AC-15.2: a plain new commit carries no rebase direction", async () => {
    const { w } = await twoReviews();
    await w.drive();
    const second = reviewPrompts(w)[1]!;
    expect(second).toContain("Review range:");
    expect(second).not.toMatch(/crosses a rebase/);
    expect(second).not.toMatch(/base-only changes excluded/);
  });

  test("AC-4.1: after a changes-requested review with an open finding the next review starts from its head", async () => {
    const { w, starts } = await twoReviews({ review: ({ count }) => count === 1 ? { status: "changes-requested", finding: { path: "feature.txt", line: 1 } } : undefined });
    await w.drive();
    expect(w.store.findings().list("issue").map((finding) => finding.state)).toEqual(["resolved"]);
    expect(rangeOf(reviewPrompts(w)[1]!)).toEqual([starts[0]!, starts[1]!]);
  });

  test("AC-10.2: the range ends at the head live when the review starts, after several pushes", async () => {
    const heads: string[] = [];
    const { w, starts } = await twoReviews({
      pushOnReturn: false,
      onExecute: async (event: HookEvent) => {
        if (event.stage === "review" && event.count === 2) { heads.push(await event.pushCommit("b1")); heads.push(await event.pushCommit("b2")); }
      },
    });
    await w.drive();
    expect(rangeOf(reviewPrompts(w)[1]!)).toEqual([starts[0]!, heads[1]!]);
  });

  test("AC-16.2: with no new commit the range is empty and the prompt says nothing changed", async () => {
    const { w, starts } = await twoReviews({ pushOnReturn: false });
    await w.drive();
    const second = reviewPrompts(w)[1]!;
    expect(rangeOf(second)).toEqual([starts[0]!, starts[0]!]);
    expect(second).toContain("Nothing changed since the last review");
  });

  test("AC-9.1: when the head moves during a review that completes, the baseline is the commit it was given, not the later head", async () => {
    const moved: string[] = [];
    const { w, starts } = await twoReviews({
      pushOnReturn: (run) => run === 2,
      review: ({ count }) => count <= 2 ? SENT_BACK : undefined,
      onAgent: async (event) => { if (event.stage === "review" && event.count === 2) moved.push(await event.pushCommit("moved")); },
    });
    await w.drive();
    const third = reviewPrompts(w)[2]!;
    expect(moved).toHaveLength(1);
    expect(rangeOf(third)).toEqual([starts[1]!, moved[0]!]);
    expect(starts[1]).not.toBe(moved[0]);
    expect(rangeOf(third)![0]).not.toBe(starts[0]);
  });

  test("AC-15.1: a range that crosses a real rebase says to inspect the item's own delta without base-only changes", async () => {
    const { w, starts } = await twoReviews({
      pushOnReturn: false,
      onExecute: async (event: HookEvent) => {
        if (event.stage !== "review" || event.count !== 2) return;
        const origin = path.join(w.root, "origin.git");
        const other = path.join(w.root, "other");
        await git(w.root, "clone", origin, other);
        await writeFile(path.join(other, "base-news.txt"), "news\n");
        await git(other, "add", ".");
        await git(other, "commit", "-m", "main moves");
        await git(other, "push", "origin", "HEAD:main");
        const workspace = w.store.getActiveWorkspace("issue")!;
        await git(workspace.path, "fetch", "origin");
        await git(workspace.path, "rebase", "origin/main");
        await git(workspace.path, "push", "--force", "origin", workspace.branch);
        event.host.headSha = await git(workspace.path, "rev-parse", "HEAD");
      },
    });
    await w.drive();
    const second = reviewPrompts(w)[1]!;
    expect(rangeOf(second)).toEqual([starts[0]!, w.host.headSha]);
    expect(rangeOf(second)![1]).not.toBe(starts[0]);
    expect(second).toContain("The range crosses a rebase");
    expect(second).toContain("base-only changes excluded");
  });
});

describe("what does not move the baseline", () => {
  test("AC-4.2: a changes-requested result without an open finding is rejected and the baseline stays", async () => {
    const stop = new AbortController();
    const starts: string[] = [];
    const { w } = await twoReviews({
      review: ({ count }) => count === 1 ? SENT_BACK : { status: "changes-requested" },
      // The item stopped at the rejected review; the world's reconciler would only replay it.
      onExecute: (event: HookEvent) => { if (event.stage === "review" && starts.length === 2) stop.abort(); },
    }, starts);
    await w.drive(40, undefined, stop.signal);
    expect(starts).toHaveLength(2);
    expect(w.store.listRunsForStage("issue", "review", "producer")).toHaveLength(2);
    expect(w.labelWrites.at(-1)).toContain("conveyor:error");
    expect(w.store.reviewBaselines().get("issue")).toBe(starts[0]!);
    expect(w.store.reviewBaselines().get("issue")).not.toBe(starts[1]!);
  });

  test("AC-7.1: a failed review leaves the baseline where it was", async () => {
    const crash = Object.assign(new Error("the runner crashed"), { kind: "protocol" });
    const { w, starts } = await twoReviews({
      failAgent: ({ stage, count }) => stage === "review" && count === 2 ? crash : undefined,
    });
    await w.drive();
    const prompts = reviewPrompts(w);
    expect(prompts).toHaveLength(3);
    expect(w.store.listRunsForStage("issue", "review", "producer").map((run) => run.status)).toContain("failed");
    expect(rangeOf(prompts[2]!)).toEqual([starts[0]!, starts[1]!]);
  });

  test("AC-8.1: an interrupted review leaves the baseline where it was", async () => {
    const stop = new AbortController();
    const { w, starts } = await twoReviews({
      onAgent: (event) => { if (event.stage === "review" && event.count === 2) stop.abort(); },
    });
    await w.drive(40, undefined, stop.signal);
    expect(w.store.listRunsForStage("issue", "review", "producer").map((run) => run.status)).toContain("interrupted");
    expect(w.store.reviewBaselines().get("issue")).toBe(starts[0]!);
    await w.restart();
    // The scheduler runs an interrupted stage again after a restart; this is that.
    const state = w.store.getStageState("issue")!;
    expect(state.status).toBe("interrupted");
    w.store.setStageState({ issueId: "issue", stageId: state.stageId, status: "ready", feedbackCycle: 0, configHash: w.config.hash });
    await w.drive();
    const prompts = reviewPrompts(w);
    expect(rangeOf(prompts.at(-1)!)![0]).toBe(starts[0]!);
  });
});

describe("whose baseline it is", () => {
  test("AC-5.1: another reviewer receives the same baseline", async () => {
    const unavailable = Object.assign(new Error("the first reviewer cannot run"), { kind: "process" });
    const { w, starts } = await twoReviews({ failAgent: ({ stage, count }) => stage === "review" && count === 2 ? unavailable : undefined });
    await w.drive();
    const runs = w.store.listRunsForStage("issue", "review", "producer");
    const agents = runs.map((run) => (w.store.listRunEvents(run.id).find((entry) => entry.type === "execution")?.payload as { agentId: string }).agentId);
    expect(new Set(agents).size).toBe(2);
    const prompts = reviewPrompts(w);
    expect(prompts.length).toBe(3);
    expect(rangeOf(prompts[1]!)).toEqual([starts[0]!, starts[1]!]);
    expect(rangeOf(prompts[2]!)).toEqual(rangeOf(prompts[1]!));
  });

  test("AC-6.1: the baseline survives a restart on the same database file", async () => {
    const stop = new AbortController();
    const starts: string[] = [];
    const { w } = await twoReviews({
      onExecute: (event: HookEvent) => { if (event.stage === "implementation" && starts.length === 1) stop.abort(); },
    }, starts);
    await w.drive(40, undefined, stop.signal);
    expect(w.store.reviewBaselines().get("issue")).toBe(starts[0]!);
    await w.restart();
    await w.drive();
    expect(rangeOf(reviewPrompts(w)[1]!)).toEqual([starts[0]!, starts[1]!]);
  });
});

describe("a previous review head that is gone", () => {
  test("AC-23.1: the prompt scopes the review to the whole change and says the head is unavailable", async () => {
    const { w, starts } = await twoReviews({
      pushOnReturn: false,
      onExecute: async (event: HookEvent) => {
        if (event.stage !== "review" || event.count !== 2) return;
        // Drop the commit review 1 covered from every ref and from the object database, then push a different one.
        const workspace = w.store.getActiveWorkspace("issue")!;
        const base = await git(workspace.path, "rev-parse", "origin/main");
        await git(workspace.path, "reset", "--hard", base);
        await git(workspace.path, "update-ref", "-d", `refs/remotes/origin/${workspace.branch}`).catch(() => undefined);
        await writeFile(path.join(workspace.path, "replacement.txt"), "replacement\n");
        await git(workspace.path, "add", ".");
        await git(workspace.path, "commit", "-m", "replacement");
        await git(workspace.path, "push", "--force", "origin", workspace.branch);
        await git(workspace.path, "reflog", "expire", "--expire=now", "--all");
        await git(workspace.path, "gc", "--prune=now");
        event.host.headSha = await git(workspace.path, "rev-parse", "HEAD");
        const reachable = await git(workspace.path, "cat-file", "-e", starts[0]!).then(() => true, () => false);
        if (reachable) throw new Error("the previous review head must be gone from the repository for this test");
      },
    });
    await w.drive();
    const second = reviewPrompts(w)[1]!;
    expect(second).toContain("Review the entire item change relative to the base branch main");
    expect(second).toContain(`The previous review head ${starts[0]} is unavailable`);
    expect(rangeOf(second)).toBeNull();
  });
});
