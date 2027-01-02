import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { recoveryWorld, type RecoveryWorld } from "../support/recovery-world";

let world: RecoveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

/** What always stays with the owner, as the prompt, the skill and the documents name it. */
const OWNER_ONLY = ["deleting data", "spending money", "secrets and access", "changing what a feature does for its users", "major dependency update", "[Manual]"];

test("the Operator's prompt and the packaged skill list every category that always stays with the owner", async () => {
  world = await recoveryWorld({ recovery: { enabled: true, windowMs: 1_500, decide: { questions: true, dependencyUpdates: "none", minPackageAgeMs: 259_200_000 } } });
  world.seed("item", 1);
  world.setBody(async () => undefined);
  world.stop("stop-1", "item");
  await world.settle();
  const prompt = world.runs[0]!.prompt;
  const skill = await readFile("skills/conveyor-operator/SKILL.md", "utf8");
  for (const [name, text] of Object.entries({ prompt, skill })) {
    for (const category of OWNER_ONLY) expect(text.includes(category), `${name} names ${category}`).toBe(true);
    expect(text.includes("operator.handQuestionToOwner"), name).toBe(true);
  }
});

test("the documents explain the decide setting, its defaults and limits, what stays with the owner and where decisions are changed", async () => {
  const documents = {
    configuration: await readFile("docs/configuration.md", "utf8"),
    operatorMcp: await readFile("docs/operator-mcp.md", "utf8"),
    spec: await readFile("SPEC.md", "utf8"),
  };
  for (const [name, text] of Object.entries(documents)) {
    for (const needle of ["decide", "dependencyUpdates", "minPackageAge", "none", "false", ...OWNER_ONLY, "Decided for you"]) expect(text.includes(needle), `${name} names ${needle}`).toBe(true);
  }
  for (const tool of ["operator.answerItemQuestion", "operator.handQuestionToOwner", "operator.approveDependencyUpdate", "decision.change", "decision.withdraw"]) {
    expect(documents.operatorMcp.includes(tool), tool).toBe(true);
  }
});
