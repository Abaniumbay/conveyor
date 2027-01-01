import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

let world: RecoveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const STEPS = ["operator.requestDeployRerun", "operator.startCheck", "operator.updateBranch", "operator.requestReview"];

test("AC-11.1 the recovery prompt, the skill, SPEC and the Operator MCP guide name the four steps and their limits", async () => {
  world = await recoveryWorld();
  world.seed("item", 1);
  world.setBody(async () => undefined);
  world.stop("stop-1", "item");
  await world.settle();
  const prompt = world.runs[0]!.prompt;
  const texts: Record<string, string> = {
    prompt,
    skill: await readFile("skills/conveyor-operator/SKILL.md", "utf8"),
    spec: await readFile("SPEC.md", "utf8"),
    operatorMcp: await readFile("docs/operator-mcp.md", "utf8"),
  };
  for (const [name, text] of Object.entries(texts)) {
    for (const needle of [...STEPS, "rerun a failed deployment", "new deployment"]) expect(text, `${name} names ${needle}`).toContain(needle);
    expect(text, name).not.toMatch(/never\s+(merge,\s+)?deploy/i);
    expect(text, name).not.toContain("can never merge, deploy");
  }
  const grant = texts.operatorMcp!.split("\n").find((line) => line.startsWith("With `web.steering.recovery.enabled`"))!;
  for (const step of STEPS) expect(grant).toContain(`\`${step}\``);
});
