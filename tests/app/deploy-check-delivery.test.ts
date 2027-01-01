// The built-in deploy check as the verify stage's gate in a whole delivery: real executor, store, service and git; the code host is the fake.
import { afterEach, describe, expect, test } from "bun:test";

import { itemTransitions } from "../../src/app/item-history";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const RUN_URL = "https://github.com/owner/my-app/actions/runs/7";

describe("the deploy check in a delivery", () => {
  test("a verify stage with the deploy check waits without a script and records the deployed commit", async () => {
    world = await deliveryWorld({ deployCheck: { workflow: "cd.yml" } });
    const w = world;
    await w.drive(200, () => { const state = w.store.getStageState("issue"); return state?.stageId === "verify" && state.status === "ready"; });

    // The host shows no run yet: the stage parks on the check, with no script step, agent run or worker job.
    await w.step();
    expect(w.store.getStageState("issue")).toMatchObject({ stageId: "verify" });
    expect(w.store.executions().getCursor("issue")).toMatchObject({ stage: "verify", list: "exit-gate", taskInstanceId: "deployed", state: "pending" });
    expect(w.scriptRuns).not.toContain("verify");
    expect(w.agentRuns).not.toContain("verify");

    // A later commit that contains the merge commit was deployed; the merge commit itself never was.
    w.host.deploy.after = ["m2"];
    w.host.deploy.containing.add("m2");
    w.host.deploy.runs.m2 = [{ id: "7", attempt: 1, url: RUN_URL, state: "success", jobs: [{ name: "deploy", state: "success" }, { name: "notify", state: "skipped" }] }];
    await w.drive();

    expect(w.scriptRuns).not.toContain("verify");
    expect(w.store.getStageState("issue")?.status).toBe("done");
    const leaving = itemTransitions(w.config, w.store, "issue")!.find((transition) => transition.fromStage === "verify");
    expect(leaving).toMatchObject({ kind: "advance", toStage: "cleanup" });
    expect(leaving!.reason).toContain("m2");
    expect(leaving!.reason).toContain(RUN_URL);
  });
});
