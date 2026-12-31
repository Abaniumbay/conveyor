import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";

import { buildSetup } from "../../src/app/setup-view";
import { loadConfig } from "../../src/config/load";
import { referenceConfigDirectory } from "../config/reference-fixture";

const bases: string[] = [];
afterEach(async () => {
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

async function reference() {
  const { directory, base } = await referenceConfigDirectory();
  bases.push(base);
  return loadConfig(directory);
}

describe("buildSetup", () => {
  test("lists the stages of each pipeline in order, with who does each step and where a failure goes", async () => {
    const setup = buildSetup(await reference());
    const pipeline = setup.pipelines[0]!;
    expect(pipeline.repositories).toEqual(["service"]);
    expect(pipeline.stages.map((stage) => stage.id).slice(0, 5)).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation"]);
    const implementation = pipeline.stages.find((stage) => stage.id === "implementation")!;
    expect(implementation).toMatchObject({ name: "Implementation", concurrency: 2, retries: 3, manualApproval: false });
    expect(implementation.actions).toContainEqual({ task: "agent.run", agents: ["kaveh", "jamshid"], manual: false, when: null, onFail: null });
    expect(implementation.gate).toContainEqual({ task: "ci.defined", agents: [], manual: false, when: "ci.required", onFail: "stops" });
    const review = pipeline.stages.find((stage) => stage.id === "review")!;
    expect(review.gate).toContainEqual({ task: "change.findingsResolved", agents: [], manual: false, when: null, onFail: "returns to Implementation" });
  });

  test("describes each repository, its runners and the rules without a secret or an environment value", async () => {
    const config = await reference();
    const withSecrets = {
      ...config,
      web: { ...config.web, sessionSecret: "session-secret-value" },
      settings: { ...config.settings, environment: { API_TOKEN: "token-value" } },
    };
    const setup = buildSetup(withSecrets);
    expect(setup.repositories[0]).toMatchObject({ id: "service", pipeline: "stages", baseBranch: "main", source: "github", ci: "github-actions · required" });
    expect(setup.runners.flatMap((runner) => runner.agents)).toContain("kaveh");
    expect(setup.rules.map((group) => group.title)).toEqual(["Delivery", "Retries and timing", "Operator", "Labels", "Dashboard"]);
    const shown = JSON.stringify(setup);
    expect(shown).not.toContain("session-secret-value");
    expect(shown).not.toContain("token-value");
    expect(shown).not.toContain("API_TOKEN");
  });

  test("shows a legacy stage's run and checks", async () => {
    const setup = buildSetup(await loadConfig(path.resolve(import.meta.dir, "../fixtures/legacy-pipeline")));
    const refinement = setup.pipelines.flatMap((pipeline) => pipeline.stages).find((stage) => stage.id === "refinement")!;
    expect(refinement.retries).toBeNull();
    expect(refinement.actions[0]).toMatchObject({ task: "agent.run", agents: ["darya"] });
  });
});
