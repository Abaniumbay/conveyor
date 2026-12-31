// `change.codeUnchanged` through the whole delivery: the stage's entry commits are recorded when the item enters it, and the exit gate
// returns the item to the configured earlier stage when the committed code differs. Real git (a bare origin, the item's worktree and
// second clones standing for a person); only the agent, CI and GitHub edges are fake.
import { afterEach, expect, test as bunTest } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";

import { createTaskRegistry } from "../../src/tasks/catalogue";
import { deliveryWorld, git, type DeliveryWorld, type HookEvent } from "../support/delivery-world";

const test = (name: string, body: () => Promise<void>) => bunTest(name, body, 120_000);

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

type Options = NonNullable<Parameters<typeof deliveryWorld>[0]>;
async function start(options: Options = {}): Promise<DeliveryWorld> {
  world = await deliveryWorld({ ci: { mode: "advisory" }, pushOnReturn: false, codeGuard: { return: "implementation" }, ...options });
  return world;
}

const transitions = (w: DeliveryWorld, from: string, to: string) => w.store.listStageTransitions("issue").filter((t) => t.fromStage === from && t.toStage === to);
const returned = (w: DeliveryWorld) => transitions(w, "review", "implementation");
const hexes = (text: string | null | undefined) => text?.match(/\b[0-9a-f]{40}\b/g) ?? [];
const workspaceOf = (w: DeliveryWorld) => w.store.getActiveWorkspace("issue")!;
const reviewReturned = (w: DeliveryWorld) => () => returned(w).length > 0;
const done = (w: DeliveryWorld) => w.store.getStageState("issue")!.status === "done";

/** A second clone of the origin, standing for a person's or another process's checkout. */
async function clone(w: DeliveryWorld, branch: string): Promise<string> {
  // Under the world's own root, so its cleanup removes the clone.
  await mkdir(path.join(w.root, "clones"), { recursive: true });
  const directory = await mkdtemp(path.join(w.root, "clones", "clone-"));
  const where = path.join(directory, "clone");
  await git(directory, "clone", `${w.root}/origin.git`, "clone");
  await git(where, "checkout", branch);
  return where;
}

/** A commit on the base branch from another clone, as a merge elsewhere would make. */
async function pushToMain(w: DeliveryWorld, file: string, content: string): Promise<void> {
  const where = await clone(w, "main");
  const existing = await Bun.file(path.join(where, file)).text().catch(() => "");
  await writeFile(path.join(where, file), content + existing);
  await git(where, "add", file);
  await git(where, "commit", "-m", `Base change ${file}`);
  await git(where, "push", "origin", "main");
}

/** Rebases the item's worktree onto the base branch and publishes it, as a person or a script does. */
async function rebaseAndPush(w: DeliveryWorld, host: HookEvent["host"], before?: () => Promise<void>): Promise<void> {
  const workspace = workspaceOf(w);
  await git(workspace.path, "fetch", "origin");
  await git(workspace.path, "rebase", "origin/main");
  await before?.();
  await git(workspace.path, "push", "--force", "origin", workspace.branch);
  host.headSha = await git(workspace.path, "rev-parse", "HEAD");
}

async function commitInWorkspace(w: DeliveryWorld, file: string, content: string): Promise<string> {
  const workspace = workspaceOf(w);
  await writeFile(path.join(workspace.path, file), content);
  await git(workspace.path, "add", file);
  await git(workspace.path, "commit", "-m", `Add ${file}`);
  return git(workspace.path, "rev-parse", "HEAD");
}

/** The gate's message must name the stage-entry commit and the commit evaluated, in this order. */
function expectNamed(reason: string | null, entry: string, evaluated: string): void {
  expect(hexes(reason)).toEqual([entry, evaluated]);
}

test("AC-1.1: a stage whose code is the same at exit as at entry passes and the item moves on", async () => {
  const w = await start();
  await w.drive();
  expect(done(w)).toBe(true);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
  expect(returned(w)).toHaveLength(0);
  expect(w.host.merges).toHaveLength(1);
});

test("AC-2.1: a commit the stage's agent pushed returns the item to the stage the gate names", async () => {
  const w = await start({ onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await event.pushCommit("review-fix"); } });
  await w.drive(60, reviewReturned(w));
  const [transition] = returned(w);
  expect(transition!.kind).toBe("correction");
  expect(transition!.reason).toContain("The item's code changed during stage review");
  expect(w.store.getStageState("issue")!.stageId).toBe("implementation");
  expect(w.host.merges).toHaveLength(0);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
});

test("AC-2.2: the task registry knows the check", async () => {
  expect(createTaskRegistry().get("change.codeUnchanged")?.kind).toBe("check");
});

test("AC-7.1: a rebase that only brings in base-branch commits passes although the head differs", async () => {
  let entry = "";
  let rebased = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      await pushToMain(w, "base-only.txt", "base\n");
      await rebaseAndPush(w, event.host);
      rebased = event.host.headSha;
      await git(workspaceOf(w).path, "merge-base", "--is-ancestor", "origin/main", rebased);
    },
  });
  await w.drive();
  expect(rebased).not.toBe(entry);
  expect(returned(w)).toHaveLength(0);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
  expect(done(w)).toBe(true);
});

async function deleteAndPush(w: DeliveryWorld, host: HookEvent["host"], file: string): Promise<void> {
  const workspace = workspaceOf(w);
  await git(workspace.path, "rm", file);
  await git(workspace.path, "commit", "-m", `Delete ${file}`);
  await git(workspace.path, "push", "origin", workspace.branch);
  host.headSha = await git(workspace.path, "rev-parse", "HEAD");
}

test("AC-13.1: the starting point survives a restart on the same database", async () => {
  const stop = new AbortController();
  let entry = "";
  let pushed = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      pushed = await event.pushCommit("before-restart");
      stop.abort();
    },
  });
  await w.drive(40, undefined, stop.signal);
  await w.restart();
  w.store.recoverInterruptedExecutions(w.config.hash);
  await w.drive(60, reviewReturned(w));
  expectNamed(returned(w)[0]!.reason, entry, pushed);
});

test("AC-18.1: a comparison that cannot be made never lets the item advance", async () => {
  let entry = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      const workspace = workspaceOf(w);
      await git(workspace.path, "reset", "--hard", await git(workspace.path, "rev-parse", "origin/main"));
      await git(workspace.path, "update-ref", "-d", `refs/remotes/origin/${workspace.branch}`).catch(() => undefined);
      await writeFile(path.join(workspace.path, "replacement.txt"), "replacement\n");
      await git(workspace.path, "add", ".");
      await git(workspace.path, "commit", "-m", "replacement");
      await git(workspace.path, "push", "--force", "origin", workspace.branch);
      await git(workspace.path, "reflog", "expire", "--expire=now", "--all");
      await git(workspace.path, "gc", "--prune=now");
      event.host.headSha = await git(workspace.path, "rev-parse", "HEAD");
      if (await git(workspace.path, "cat-file", "-e", entry).then(() => true, () => false)) throw new Error("the entry head must be gone for this test");
    },
  });
  await w.drive(30, () => w.executed.includes("review") && (w.store.getStageState("issue")!.stageId !== "review" || blocked(w)));
  expect(w.host.merges).toHaveLength(0);
  const reasons = w.store.listStageTransitions("issue").map((t) => t.reason ?? "").join("\n");
  expect(reasons).toContain(`the commit ${entry} from the entry of stage review is not in the repository`);
});

const SPENT_REASON = "Return loop guard tripped";
const blocked = (w: DeliveryWorld) => w.store.getStageState("issue")?.status === "blocked";
const pushEveryReview = (event: HookEvent) => event.stage === "review" ? event.pushCommit(`change-${event.count}`) : undefined;

test("AC-23.1: one return uses one unit of the return budget", async () => {
  const w = await start({
    settings: { maxReturns: 2 },
    onAgent: async (event) => { if (event.stage === "review" && event.count <= 2) await event.pushCommit(`c${event.count}`); },
  });
  await w.drive();
  expect(returned(w)).toHaveLength(2);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(3);
  expect(done(w)).toBe(true);
});
