import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { explainStop } from "../../src/core/stop-explanation";
import { CRASH, EXIT_ONE, PROTOCOL_FAILURE, RETURNED, SUCCESS, setup as build } from "../support/service-script-world";

const directories: string[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const setup = (script: string, killed: boolean, stages: Parameters<typeof build>[2], memory?: string | null, kill?: Parameters<typeof build>[3]["kill"]) => build(script, killed, stages, { cleanups, directories, ...(memory === undefined ? {} : { memory }), ...(kill ? { kill } : {}) });

describe("a script step whose container was killed for memory, in a real stage", () => {

  test("AC-1.2, AC-3.1, AC-4.1, AC-5.1, AC-6.1: a failed step stops the item for intervention with no retry, and says why", async () => {
    const { service, store, labelWrites, delays, execute, started } = await setup(CRASH, true, "alone");
    try {
      await execute();
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
      expect(labelWrites.at(-1)).toContain("conveyor:needs-intervention");
      expect(labelWrites.at(-1)).not.toContain("conveyor:error");
      expect(delays).toEqual([]);
      expect(store.getIssue("issue")?.warning ?? "").not.toContain("will retry");
      expect(await started()).toBe(1);
      const reason = store.listConversationMessages("issue").map((message) => message.message).join("\n");
      expect(reason).toContain("a process was killed because memory ran out");
      expect(reason).toContain("run-implementation");
      expect(reason).toContain("limit 64MiB");
      expect(reason).toContain("peak 60MiB");
      expect(reason).toContain("settings.resources.memory");
      expect(reason).not.toMatch(/uncommitted changes/);
    } finally {
      await service.close();
    }
  });

  test("AC-7.1: after the stop no further agent run starts, however often the item is executed again; without a kill the item goes back to the agent", async () => {
    const stopped = await setup(PROTOCOL_FAILURE, true, "agent");
    try {
      // The agent's stage passes, the script of the next stage fails after a kill.
      for (let pass = 0; pass < 6 && stopped.store.getIssue("issue")?.projectedState === "active"; pass += 1) await stopped.execute();
      expect(stopped.store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "verify" });
      expect(stopped.harnessRuns).toHaveLength(1);
      await stopped.execute();
      await stopped.execute();
      expect(stopped.harnessRuns).toHaveLength(1);
      expect(await stopped.started()).toBe(1);
    } finally {
      await stopped.service.close();
    }
    const returned = await setup(PROTOCOL_FAILURE, false, "agent");
    try {
      for (let pass = 0; pass < 6 && returned.harnessRuns.length < 2 && returned.store.getIssue("issue")?.projectedState === "active"; pass += 1) await returned.execute();
      expect(returned.harnessRuns).toHaveLength(2);
    } finally {
      await returned.service.close();
    }
  });
});
