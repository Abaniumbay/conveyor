// The review baseline through the real service: which commit a review is told it starts from, and when that moves.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";

import { cliGit, type ReviewRangeResult } from "../../src/workspace/git";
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

  test("AC-4.1: after a changes-requested review with an open finding the next review starts from its head", async () => {
    const { w, starts } = await twoReviews({ review: ({ count }) => count === 1 ? { status: "changes-requested", finding: { path: "feature.txt", line: 1 } } : undefined });
    await w.drive();
    expect(w.store.findings().list("issue").map((finding) => finding.state)).toEqual(["resolved"]);
    expect(rangeOf(reviewPrompts(w)[1]!)).toEqual([starts[0]!, starts[1]!]);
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

/** The owner sends the stopped item back to implementation on GitHub; the real reconciler reads the label. */
async function sendBackToImplementation(w: DeliveryWorld) {
  w.editLabelsOnGitHub((labels) => [...labels.filter((label) => !label.startsWith("conveyor:")), "conveyor:implementation"]);
  await w.deliverIssueEvent("labeled", `retry-${w.executed.length}`);
}
