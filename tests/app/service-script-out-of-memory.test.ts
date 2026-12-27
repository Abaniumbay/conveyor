import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";

import { CRASH, EXIT_ONE, PROTOCOL_FAILURE, RETURNED, SUCCESS, setup as build } from "../support/service-script-world";

const directories: string[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const setup = (script: string, killed: boolean, stages: Parameters<typeof build>[2], memory?: string | null) => build(script, killed, stages, { cleanups, directories, ...(memory === undefined ? {} : { memory }) });

describe("a script step whose container was killed for memory, in a real stage", () => {
  test("AC-1.2: a step that succeeds after the kill does not stop the item and leaves one warning of the script kind", async () => {
    const { service, store, execute } = await setup(`cat > /dev/null; printf '${SUCCESS}'`, true, "alone");
    try {
      await execute();
      expect(store.getIssue("issue")?.projectedState).not.toBe("needs-intervention");
      const events = store.events().read({ issueId: "issue" }).filter((event) => event.type === "step.memoryKilled");
      expect(events.map(({ payload }) => payload)).toMatchObject([{ kind: "script", memory: 64 * 1024 ** 2 }]);
    } finally {
      await service.close();
    }
  });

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
      expect(reason).toMatch(/out of memory/i);
      expect(reason).toContain("run-implementation");
      expect(reason).toContain("64MiB");
      expect(reason).toContain("settings.resources.memory");
      expect(reason).not.toMatch(/uncommitted changes/);
    } finally {
      await service.close();
    }
  });

  test("AC-7.2: when the kill reports no limit the why still says the container ran out of memory, with no placeholder", async () => {
    const { service, store, execute } = await setup(CRASH, true, "alone", null);
    try {
      await execute();
      const view = explainStop(store, "issue")!;
      expect(view.why).toContain("ran out of memory");
      expect(view.why).not.toMatch(/undefined|null|NaN|unknown/);
      expect(view.certainty).toBe("certain");
      expect(view.options.filter((option) => option.recommended)[0]!.kind).not.toBe("retry-now");
    } finally {
      await service.close();
    }
  });

  test("AC-7.1 AC-8.1 AC-9.1: with no Operator the explanation says the container ran out of memory and its limit, tells the owner to raise it before retrying, and does not recommend retrying now", async () => {
    const { service, store, execute } = await setup(CRASH, true, "alone");
    try {
      await execute();
      const view = explainStop(store, "issue")!;
      expect(view.certainty).toBe("certain");
      expect(view.why).toContain("ran out of memory");
      expect(view.why).toContain("64MiB");
      expect(view.why).not.toContain("not known");
      expect(view.whoActs).toContain("settings.resources.memory");
      expect(view.whoActs.toLowerCase().indexOf("raise")).toBeGreaterThanOrEqual(0);
      expect(view.whoActs.toLowerCase().indexOf("raise")).toBeLessThan(view.whoActs.toLowerCase().indexOf("retry"));
      expect(view.whoActs).not.toBe("You: choose an option below, or answer in your own words.");
      const recommended = view.options.filter((option) => option.recommended);
      expect(view.options.length).toBeGreaterThanOrEqual(2);
      expect(view.options.length).toBeLessThanOrEqual(4);
      expect(recommended).toHaveLength(1);
      expect(recommended[0]!.recommendedReason?.trim()).toBeTruthy();
      expect(recommended[0]!.kind).not.toBe("retry-now");
    } finally {
      await service.close();
    }
  });

  test("AC-2.2, AC-3.1: a reported failure does not follow the gate's route back to an earlier stage", async () => {
    const { service, store, execute, started } = await setup(PROTOCOL_FAILURE, true, "returns");
    try {
      await execute();
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
      expect(await started()).toBe(1);
      expect(store.listConversationMessages("issue").map((message) => message.message).join("\n")).toMatch(/out of memory/i);
    } finally {
      await service.close();
    }
  });

  test("AC-7.1, AC-18.1: after the stop nothing is started for the item, where without a kill the item goes back to the earlier stage", async () => {
    const stopped = await setup(PROTOCOL_FAILURE, true, "returns");
    try {
      await stopped.execute();
      expect(stopped.store.getIssue("issue")).toMatchObject({ projectedState: "needs-intervention", projectedStage: "implementation" });
      expect(await stopped.started()).toBe(1);
    } finally {
      await stopped.service.close();
    }
    const returned = await setup(RETURNED, false, "returns");
    try {
      await returned.execute();
      // AC-18.1: without a kill the reported failure follows the gate's route.
      expect(returned.store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "planning" });
      expect(returned.store.events().read({ issueId: "issue" }).filter((event) => event.type === "step.memoryKilled")).toEqual([]);
      expect(await returned.started()).toBe(1);
    } finally {
      await returned.service.close();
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

  test("AC-19.1: an ordinary exit code 1 without a kill stops with the script's own failure, not retried", async () => {
    const { service, store, delays, execute } = await setup(EXIT_ONE, false, "alone");
    try {
      await execute();
      expect(delays).toEqual([]);
      expect(store.listStageTransitions("issue").at(-1)).toMatchObject({ kind: "stopped", reason: expect.stringContaining("process exited with code") });
    } finally {
      await service.close();
    }
  });
});
