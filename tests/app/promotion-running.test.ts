import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import type { CommandActor } from "../../src/commands/bus";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const operator: CommandActor = { kind: "user", id: "root", name: "root", role: "superuser" };

/** A deploy script that runs until a file appears, so that a promotion can land while it runs. */
const WAITING_DEPLOY = [
  'import { existsSync } from "node:fs";',
  'import { writeFile } from "node:fs/promises";',
  'await writeFile("script-ready", String(process.pid));',
  'while (!existsSync("script-release")) await Bun.sleep(20);',
].join("\n");

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Item `issue` runs its deploy step through the public service; item `queued` waits for the one slot. */
async function running() {
  world = await deliveryWorld({ interruptGrace: "50ms", publicLifecycle: true, deployScript: WAITING_DEPLOY });
  const w = world;
  w.store.setIssueProjection("issue", { stage: "deploy", state: "active", warning: null });
  w.editLabelsOnGitHub(() => ["conveyor", "conveyor:deploy"]);
  w.store.setStageState({ issueId: "issue", stageId: "deploy", status: "ready", feedbackCycle: 0, configHash: w.config.hash });
  const folder = path.join(w.root, "repos", "conveyor");
  await w.service.postIssueMessage("issue", "Start deploy", "operator");
  await until(() => existsSync(path.join(folder, "script-ready")), "the deploy script to start");
  w.store.upsertIssue({ id: "queued", repositoryId: "conveyor", sourceNumber: 2, sourceUrl: "https://example.com/2", title: "Queued", body: "", sourceState: "open", labels: ["conveyor", "conveyor:deploy"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
  w.store.setQueueRank("queued", w.store.nextQueueRank());
  w.store.setIssueProjection("queued", { stage: "deploy", state: "active", warning: null });
  w.store.setStageState({ issueId: "queued", stageId: "deploy", status: "ready", feedbackCycle: 0, configHash: w.config.hash });
  const pid = Number(await readFile(path.join(folder, "script-ready"), "utf8"));
  const snapshot = () => ({
    active: w.service.activeWork().items.map((entry) => entry.issueId),
    runs: w.store.listIssueRuns("issue").map((run) => [run.id, run.status]),
    stage: w.store.getStageState("issue")?.status,
    alive: (() => { try { process.kill(pid, 0); return true; } catch { return false; } })(),
  });
  return { w, folder, snapshot };
}

describe("promoting while another item runs", () => {
  test("AC-28.1 AC-28.2 a promotion of the waiting item or of the running one leaves the running step alone, and it ends with its own outcome", async () => {
    const { w, folder, snapshot } = await running();
    const before = snapshot();
    expect(before.active).toEqual(["issue"]);
    expect(before.alive).toBe(true);

    await w.service.commands.dispatch("item.promote", { issueId: "queued" }, operator);
    await Bun.sleep(100);
    expect(w.store.promotionOf("queued")).toBe(1);
    expect(snapshot()).toEqual(before);
    expect(w.store.getStageState("queued")?.status).toBe("ready");
    expect(w.service.activeWork().items.map((entry) => entry.issueId)).not.toContain("queued");

    await w.service.commands.dispatch("item.promote", { issueId: "issue" }, operator);
    await w.service.commands.dispatch("item.unpromote", { issueId: "issue" }, operator);
    await Bun.sleep(100);
    expect(snapshot()).toEqual(before);

    // Nothing may start the queued item once the step ends: this world has no source issue for it.
    w.store.setStageState({ issueId: "queued", stageId: "deploy", status: "awaiting-source", feedbackCycle: 0, configHash: w.config.hash });
    await writeFile(path.join(folder, "script-release"), "");
    await until(() => w.service.activeWork().items.length === 0, "the deploy step to end");
    expect(w.store.getStageState("issue")?.status).not.toBe("interrupted");
    expect(w.store.listIssueRuns("issue").map((run) => run.status)).not.toContain("interrupted");
  });
});
