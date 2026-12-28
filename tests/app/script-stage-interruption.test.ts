import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";
import { until } from "../support/wait";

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
    interruptGrace: "50ms",
    publicLifecycle: true,
    deployScript: [
      'import { writeFile } from "node:fs/promises";',
      // The descendant ends on a request (SIGTERM) or when the test writes the release file.
      'const child = Bun.spawn(["sh", "-c", "while [ ! -e release ]; do sleep 0.05; done"]);',
      'await writeFile("script-ready", String(child.pid));',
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

  await w.service.pauseIssue("issue", "operator");
  await until(() => w.store.getStageState("issue")?.status === "interrupted");

  // The test has not let the script's descendant go, so the script's own completion was still held back.
  expect(existsSync(path.join(folder, "release"))).toBe(false);
  expect(w.store.getStageState("issue")).toMatchObject({ stageId: "deploy", status: "interrupted" });
});
