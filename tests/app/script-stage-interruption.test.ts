import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";
import { processGone, until } from "../support/wait";

let world: DeliveryWorld | null = null;
let release: (() => Promise<void>) | null = null;
afterEach(async () => {
  // The descendant holds the script's output open until it is let go.
  await release?.();
  release = null;
  await world?.close();
  world = null;
});

test("records an interrupted deploy before a SIGTERM-responsive descendant can hold stdout open", async () => {
  world = await deliveryWorld({
    interruptGrace: "30s",
    publicLifecycle: true,
    deployScript: [
      'import { rename, writeFile } from "node:fs/promises";',
      // The descendant ends on a request (SIGTERM) or when the test writes the release file.
      'const child = Bun.spawn(["sh", "-c", "while [ ! -e release ]; do sleep 0.05; done"], { stdout: "inherit", stderr: "inherit" });',
      // The pid is published whole: written aside and renamed into place.
      'await writeFile("script-ready.partial", String(child.pid));',
      'await rename("script-ready.partial", "script-ready");',
      'setInterval(() => {}, 1 << 30);',
      'await new Promise<never>(() => {});',
    ].join("\n"),
  });
  const w = world;
  const folder = path.join(w.root, "repos", "conveyor");
  release = () => writeFile(path.join(folder, "release"), "");
  w.store.setIssueProjection("issue", { stage: "deploy", state: "active", warning: null });
  w.store.setStageState({ issueId: "issue", stageId: "deploy", status: "ready", feedbackCycle: 0, configHash: w.config.hash });

  await w.service.postIssueMessage("issue", "Start deploy", "operator");
  await until(() => existsSync(path.join(folder, "script-ready")));
  const descendant = Number(await readFile(path.join(folder, "script-ready"), "utf8"));
  expect(descendant).toBeGreaterThan(0);

  await w.service.pauseIssue("issue", "operator");
  await until(() => w.store.getStageState("issue")?.status === "interrupted");

  // The stop signal reached the descendant (the whole process group) and ended it; the test never let it go, so
  // its own completion was still held back when the interruption was recorded and when it ended.
  await until(() => processGone(descendant));
  expect(existsSync(path.join(folder, "release"))).toBe(false);
  expect(w.store.getStageState("issue")).toMatchObject({ stageId: "deploy", status: "interrupted" });
});
