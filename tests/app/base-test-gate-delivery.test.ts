// The packaged implementation stage with the base-run act and `change.baseTestsFailed`, through the whole delivery:
// real stage executor, compiled packaged plan and gate, with fakes only for CI, the code host and the harness.
import { afterEach, describe, expect, test } from "bun:test";

import { bwrapUnavailableReason } from "../support/bwrap";
import { deliveryWorld, git, type DeliveryWorld } from "../support/delivery-world";
import { writeFile } from "node:fs/promises";
import path from "node:path";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;

describe("the base-test act and check without the setting", () => {
  test("AC-7.3: a repository without settings.baseTests keeps delivering and no base-test command runs", async () => {
    world = await deliveryWorld();
    const w = world;
    await w.drive();
    expect(w.store.getStageState("issue")?.status).toBe("done");
    expect([...new Set(w.executed)]).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "quality", "review", "merge", "deploy", "verify", "cleanup"]);
    expect(w.scriptRuns).toEqual(["deploy", "verify"]);
  });
});

describeSandbox("the base-test gate in a whole delivery", () => {
  test("AC-8.3: a linked test that passes on the base returns to the next implementation attempt before quality, and the fixed attempt moves on", async () => {
    world = await deliveryWorld({
      baseTests: true,
      // The second attempt makes the linked test fail on the base: feature.txt at the change head says so.
      onAgent: async ({ stage, count, host }) => {
        if (stage !== "implementation" || count !== 2) return;
        const workspace = world!.store.getActiveWorkspace("issue")!;
        await writeFile(path.join(workspace.path, "feature.txt"), "fails-on-base\n");
        await git(workspace.path, "add", "feature.txt");
        await git(workspace.path, "commit", "-m", "Make the test need the change");
        await git(workspace.path, "push", "origin", workspace.branch);
        host.headSha = await git(workspace.path, "rev-parse", "HEAD");
      },
    });
    const w = world;
    await w.drive();
    expect(w.store.getStageState("issue")?.status).toBe("done");
    const implementation = w.prompts.filter((entry) => entry.stage === "implementation");
    expect(implementation.length).toBeGreaterThanOrEqual(2);
    expect(implementation[0]!.prompt).not.toContain("pass on the base branch");
    expect(implementation[1]!.prompt).toContain("pass on the base branch");
    expect(implementation[1]!.prompt).toContain("works");
    expect(implementation[1]!.prompt).toContain("feature.txt");
    const order = w.executed;
    expect(order.indexOf("quality")).toBeGreaterThan(order.lastIndexOf("implementation"));
  });
});
