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

test("AC-1.2: a passing check leaves the decision to the next gate, which returns the item for its own reason", async () => {
  const w = await start({ review: ({ count }) => count === 1 ? { status: "changes-requested", finding: { path: "feature.txt", line: 1 } } : undefined });
  await w.drive();
  expect(returned(w)).toHaveLength(1);
  expect(returned(w)[0]!.reason).not.toContain("code changed during stage");
  expect(w.store.listStageTransitions("issue").find((t) => t.fromStage === "review" && t.toStage === "implementation")!.reason).toContain("finding");
  expect(done(w)).toBe(true);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(2);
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

test("AC-3.1: a commit a person pushed counts although the workspace still has the old head", async () => {
  let entry = "";
  let person = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      const branch = workspaceOf(w).branch;
      const where = await clone(w, branch);
      await writeFile(path.join(where, "person.txt"), "person\n");
      await git(where, "add", "person.txt");
      await git(where, "commit", "-m", "Person");
      await git(where, "push", "origin", branch);
      person = await git(where, "rev-parse", "HEAD");
      event.host.headSha = person;
      expect(await git(workspaceOf(w).path, "rev-parse", "HEAD")).toBe(entry);
    },
  });
  await w.drive(60, reviewReturned(w));
  expectNamed(returned(w)[0]!.reason, entry, person);
});

test("AC-4.1: an unpublished commit in the workspace counts", async () => {
  let entry = "";
  let local = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => { if (event.stage === "review" && event.count === 1) local = await commitInWorkspace(w, "script-made.txt", "script\n"); },
  });
  await w.drive(60, reviewReturned(w));
  expectNamed(returned(w)[0]!.reason, entry, local);
  expect(await git(workspaceOf(w).path, "rev-parse", `origin/${workspaceOf(w).branch}`)).toBe(entry);
});

test("AC-5.1: commits unpublished at stage entry belong to the starting point, so an unchanged item passes", async () => {
  let ahead = "";
  const w = await start({
    checkOnlyStageBefore: ["review"],
    onExecute: async (event) => { if (event.stage === "before-review" && event.count === 1) await commitInWorkspace(w, "early-local.txt", "early\n"); },
    onAgent: async (event) => {
      if (event.stage === "review") ahead = await git(workspaceOf(w).path, "rev-list", "--count", `origin/${workspaceOf(w).branch}..HEAD`);
    },
  });
  await w.drive();
  expect(ahead).toBe("1");
  expect(returned(w)).toHaveLength(0);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
  expect(done(w)).toBe(true);
});

test("AC-5.2: a second unpublished commit during the stage is detected against the entry head", async () => {
  let early = "";
  let second = "";
  const w = await start({
    checkOnlyStageBefore: ["review"],
    onExecute: async (event) => { if (event.stage === "before-review" && event.count === 1) early = await commitInWorkspace(w, "early-local.txt", "early\n"); },
    onAgent: async (event) => { if (event.stage === "review" && event.count === 1) second = await commitInWorkspace(w, "during-review.txt", "during\n"); },
  });
  await w.drive(60, reviewReturned(w));
  expectNamed(returned(w)[0]!.reason, early, second);
});

test("AC-6.1: uncommitted edits do not count", async () => {
  const w = await start({
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      const where = workspaceOf(w).path;
      await writeFile(path.join(where, "README.md"), "# repo\nedited\n");
      await writeFile(path.join(where, "feature.txt"), "staged edit\n");
      await git(where, "add", "feature.txt");
      await writeFile(path.join(where, "scratch.txt"), "scratch\n");
    },
  });
  await w.drive();
  expect(returned(w)).toHaveLength(0);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
  expect(done(w)).toBe(true);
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

test("AC-7.2: base lines that shift a file the item also edited are not an item change", async () => {
  const w = await start({
    onAgent: async (event) => {
      if (event.stage === "implementation" && event.count === 1) {
        const file = path.join(workspaceOf(w).path, "README.md");
        await writeFile(file, `${await Bun.file(file).text()}item line\n`);
        await git(workspaceOf(w).path, "commit", "-am", "Item line");
      }
      if (event.stage === "review" && event.count === 1) {
        await pushToMain(w, "README.md", "base 1\nbase 2\nbase 3\n");
        await rebaseAndPush(w, event.host);
      }
    },
  });
  await w.drive();
  expect(returned(w)).toHaveLength(0);
  expect(done(w)).toBe(true);
});

test("AC-8.1: a rebase that also changes the item's code fails the check", async () => {
  let entry = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      await pushToMain(w, "base-only.txt", "base\n");
      await rebaseAndPush(w, event.host, async () => {
        await writeFile(path.join(workspaceOf(w).path, "feature.txt"), "changed during rebase\n");
        await git(workspaceOf(w).path, "commit", "-a", "--amend", "--no-edit");
      });
    },
  });
  await w.drive(60, reviewReturned(w));
  expectNamed(returned(w)[0]!.reason, entry, w.host.headSha);
});

async function deleteAndPush(w: DeliveryWorld, host: HookEvent["host"], file: string): Promise<void> {
  const workspace = workspaceOf(w);
  await git(workspace.path, "rm", file);
  await git(workspace.path, "commit", "-m", `Delete ${file}`);
  await git(workspace.path, "push", "origin", workspace.branch);
  host.headSha = await git(workspace.path, "rev-parse", "HEAD");
}

test("AC-9.1: a commit that only deletes a file of the base branch is a change", async () => {
  const w = await start({ onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await deleteAndPush(w, event.host, "README.md"); } });
  await w.drive(60, reviewReturned(w));
  expect(returned(w)).toHaveLength(1);
});

test("AC-9.2: deleting a file the item added is a change", async () => {
  const w = await start({ onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await deleteAndPush(w, event.host, "feature.txt"); } });
  await w.drive(60, reviewReturned(w));
  expect(returned(w)).toHaveLength(1);
});

test("AC-10.1: a modified binary file is a change", async () => {
  const w = await start({
    onAgent: async (event) => {
      const where = workspaceOf(w);
      if (event.stage === "implementation" && event.count === 1) {
        await writeFile(path.join(where.path, "asset.bin"), new Uint8Array([0, 1, 2, 3]));
        await git(where.path, "add", "asset.bin");
        await git(where.path, "commit", "-m", "Add asset");
      }
      if (event.stage === "review" && event.count === 1) {
        expect(await git(where.path, "ls-tree", "-r", "--name-only", "HEAD")).toContain("asset.bin");
        await writeFile(path.join(where.path, "asset.bin"), new Uint8Array([0, 1, 2, 4]));
        await git(where.path, "commit", "-am", "Change asset");
        await git(where.path, "push", "origin", where.branch);
        event.host.headSha = await git(where.path, "rev-parse", "HEAD");
      }
    },
  });
  await w.drive(60, reviewReturned(w));
  expect(returned(w)).toHaveLength(1);
});

test("AC-11.1: the starting point is taken at entry, before the stage's first action", async () => {
  let entry = "";
  const w = await start({
    onExecute: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      entry = event.host.headSha;
      await event.pushCommit("before-first-action");
    },
  });
  await w.drive(60, reviewReturned(w));
  expect(hexes(returned(w)[0]!.reason)[0]).toBe(entry);
});

test("AC-12.1: a retry does not reset the starting point", async () => {
  let entry = "";
  const w = await start({
    failAgent: ({ stage, count }) => stage === "review" && count === 1 ? Object.assign(new Error("the runner crashed"), { kind: "process" }) : undefined,
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await event.pushCommit("first-attempt"); },
  });
  await w.drive(60, reviewReturned(w));
  expect(w.agentRuns.filter((stage) => stage === "review").length).toBeGreaterThanOrEqual(2);
  expect(hexes(returned(w)[0]!.reason)[0]).toBe(entry);
});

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

test("AC-14.1: a run that pushed and then failed does not hide its change", async () => {
  const w = await start({
    failAgent: ({ stage, count }) => stage === "review" && count === 1 ? Object.assign(new Error("the runner crashed"), { kind: "process" }) : undefined,
    onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await event.pushCommit("then-crash"); },
  });
  await w.drive(60, reviewReturned(w));
  expect(w.store.listRunsForStage("issue", "review", "producer").map((run) => run.status)).toContain("failed");
  expect(returned(w)).toHaveLength(1);
  expect(w.host.merges).toHaveLength(0);
});

test("AC-15.1: an interrupted run's unpublished commit is detected by the resumed stage", async () => {
  const stop = new AbortController();
  let local = "";
  const w = await start({
    onAgent: async (event) => {
      if (event.stage !== "review" || event.count !== 1) return;
      local = await commitInWorkspace(w, "unpublished.txt", "unpublished\n");
      stop.abort();
    },
  });
  await w.drive(40, undefined, stop.signal);
  expect(w.store.listRunsForStage("issue", "review", "producer").map((run) => run.status)).toContain("interrupted");
  await w.restart();
  w.store.recoverInterruptedExecutions(w.config.hash);
  await w.drive(60, reviewReturned(w));
  expect(hexes(returned(w)[0]!.reason)[1]).toBe(local);
  expect(local).not.toBe(w.host.headSha);
});

test("AC-16.1: handed back unchanged, the new visit passes", async () => {
  const w = await start({ onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await event.pushCommit("first-visit-change"); } });
  await w.drive();
  expect(returned(w)).toHaveLength(1);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(2);
  expect(done(w)).toBe(true);
});

test("AC-16.2: each entry takes its own starting point", async () => {
  const entries: string[] = [];
  let first = "";
  const w = await start({
    settings: { maxReturns: 5 },
    onExecute: (event) => { if (event.stage === "review") entries.push(event.host.headSha); },
    onAgent: async (event) => {
      if (event.stage !== "review") return;
      const pushed = await event.pushCommit(`v${event.count}`);
      if (event.count === 1) first = pushed;
    },
  });
  await w.drive(80, () => returned(w).length === 2);
  const [one, two] = returned(w);
  expect(hexes(one!.reason)[0]).toBe(entries[0]!);
  expect(hexes(two!.reason)[0]).toBe(first);
  expect(first).not.toBe(entries[0]!);
});

test("AC-17.1: the message names the entry commit and the evaluated commit, and the next stage's prompt carries it", async () => {
  let entry = "";
  let gate = "";
  const w = await start({
    onExecute: (event) => { if (event.stage === "review" && event.count === 1) entry = event.host.headSha; },
    onAgent: async (event) => { if (event.stage === "review" && event.count === 1) gate = await event.pushCommit("named"); },
  });
  await w.drive(60, () => w.prompts.filter((p) => p.stage === "implementation").length >= 2);
  const [transition] = returned(w);
  expectNamed(transition!.reason, entry, gate);
  const prompt = w.prompts.filter((p) => p.stage === "implementation")[1]!.prompt;
  expect(prompt).toContain(transition!.reason!);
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

test("AC-23.2: the check shares the budget with the other gates' returns", async () => {
  const w = await start({
    settings: { maxReturns: 2 },
    review: ({ count }) => count === 1 ? { status: "changes-requested", finding: { path: "feature.txt", line: 1 } } : undefined,
    onAgent: async (event) => { if (event.stage === "review" && event.count >= 2) await event.pushCommit(`c${event.count}`); },
  });
  await w.drive(100, () => blocked(w));
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(3);
  const stop = w.store.listStageTransitions("issue").map((t) => t.reason ?? "").find((reason) => reason.includes(SPENT_REASON))!;
  expect(stop).toContain("2 returns used (review 2)");
});

test("AC-24.1: with the budget spent a failing check stops the item with the return-limit reason", async () => {
  let entry = "";
  let evaluated = "";
  const w = await start({
    settings: { maxReturns: 1 },
    onExecute: (event) => { if (event.stage === "review" && event.count === 2) entry = event.host.headSha; },
    onAgent: async (event) => { if (event.count === 2) evaluated = (await pushEveryReview(event)) ?? evaluated; else await pushEveryReview(event); },
  });
  await w.drive(100, () => blocked(w));
  expect(w.store.getStageState("issue")!.stageId).toBe("review");
  expect(returned(w)).toHaveLength(1);
  const stop = w.store.listStageTransitions("issue").map((t) => t.reason ?? "").find((reason) => reason.includes(SPENT_REASON))!;
  expect(stop).toContain("1 returns used (review 1)");
  expect(stop).toContain("(maxReturns 1)");
  expect(stop).toContain("The item's code changed during stage review");
  expect(entry).toMatch(/^[0-9a-f]{40}$/);
  expect(hexes(stop)).toEqual([entry, evaluated]);
  const stopped = w.store.listStageTransitions("issue").find((t) => t.kind === "stopped")!;
  expect(w.store.stopCause(stopped.id)).toBe("Return limit");
});

test("AC-24.2: with no return budget the first change stops the item", async () => {
  const w = await start({ settings: { maxReturns: 0 }, onAgent: async (event) => { await pushEveryReview(event); } });
  await w.drive(40, () => blocked(w));
  expect(returned(w)).toHaveLength(0);
  expect(w.agentRuns.filter((stage) => stage === "implementation")).toHaveLength(1);
  const stop = w.store.listStageTransitions("issue").map((t) => t.reason ?? "").find((reason) => reason.includes(SPENT_REASON))!;
  expect(stop).toContain("0 returns used");
  expect(stop).toContain("(maxReturns 0)");
});

test("AC-25.1: a stage that omits the check is unaffected", async () => {
  const w = await start({ codeGuard: undefined as never, onAgent: async (event) => { if (event.stage === "review" && event.count === 1) await event.pushCommit("unguarded"); } });
  await w.drive();
  expect(returned(w)).toHaveLength(0);
  expect(w.agentRuns.filter((stage) => stage === "review")).toHaveLength(1);
  expect(done(w)).toBe(true);
  expect(w.store.listStageTransitions("issue").some((t) => t.reason?.includes("code changed"))).toBe(false);
});

test("AC-26.1: with stages of their own names the configured target gets the item back", async () => {
  const w = await start({
    codeGuard: undefined as never, codeGuardStages: true,
    onExecute: async (event) => { if (event.stage === "audit" && event.count === 1) await event.pushCommit("audit-change"); },
  });
  await w.drive(60, () => transitions(w, "audit", "polish").length > 0);
  expect(transitions(w, "audit", "polish")[0]!.reason).toContain("The item's code changed during stage audit");
  expect(transitions(w, "audit", "implementation")).toHaveLength(0);
  await w.drive();
  expect(done(w)).toBe(true);
  expect(w.executed.filter((stage) => stage === "audit")).toHaveLength(2);
});
