// A reviewer's blocked result that rests only on an open finding continues through a return to implementation, whole delivery.
import { afterEach, describe, expect, test } from "bun:test";

import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

const worlds: DeliveryWorld[] = [];
afterEach(async () => { await Promise.all(worlds.splice(0).map((w) => w.close())); });

describe("continuing blocked work through the service", () => {
  test("the correction run receives the finding and the reviewer's reason, and no stop is recorded", async () => {
    const reason = "Blocked: open finding {finding} is unresolved and must be fixed in the code.";
    const w = await deliveryWorld({
      steering: true, settings: { continueBlockedWork: true }, pushOnReturn: true,
      review: ({ count }) => (count === 1 ? { finding: {}, blocked: reason } : undefined),
    });
    worlds.push(w);
    await w.drive();
    const stages = w.agentRuns.filter((stage) => stage === "implementation" || stage === "review");
    expect(stages.slice(0, 3)).toEqual(["implementation", "review", "implementation"]);
    const finding = w.store.findings().listVisible("issue")[0]!;
    const second = w.prompts.filter((entry) => entry.stage === "implementation")[1]!.prompt;
    expect(second).toContain(finding.id);
    expect(second).toContain("A problem.");
    expect(second).toContain(reason.replace("{finding}", finding.id));
    expect(w.store.getIssue("issue")!.labels.some((label) => label.endsWith(":blocked"))).toBe(false);
  });
});
