import { afterEach, expect, test } from "bun:test";

import type { Harness } from "../../src/harness/types";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";
import { until as waitUntil } from "../support/wait";

const worlds: RecoveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((world) => world.close())); });

test("AC-6.2: a recovery agent whose harness cannot run the Operator starts no recovery run and the stop is handed to the owner", async () => {
  const harness: Harness = { id: "claude-code", capabilities: { sessionResume: false } as Harness["capabilities"], profile: claudeCodeProfile, run: async () => { throw new Error("not an Operator run"); } };
  const w = await recoveryWorld({ primary: "standby", harnesses: { "claude-code": harness }, realOperator: true });
  worlds.push(w);
  w.seed("item", 1);
  w.stop("stop-1", "item");
  // Failing runs are retried until the recovery window (1.5 s here) ends; then the stop goes to the owner.
  await waitUntil(async () => { await w.settle(); return w.store.recoveryStop("stop-1")?.status === "handed-over"; });
  expect(w.store.listRunsByKind("steering", 10).filter((run) => w.store.getRun(run.id)?.status === "succeeded")).toEqual([]);
  expect(w.store.recoveryStop("stop-1")?.status).toBe("handed-over");
});
