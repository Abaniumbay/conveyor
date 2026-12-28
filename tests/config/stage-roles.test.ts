import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

import { hasRole, pipelineStages, stageIdHasRole, stageWithRole, type RoleStage, type StageRole } from "../../src/config/stage-roles";

const ROLES: StageRole[] = ["review", "planning", "refinement", "deployment"];
type Raw = { id: string; actions?: Array<{ id?: string; task: string }>; "exit-gate"?: Array<{ task: string }> };
const stageOf = (raw: Raw): RoleStage => ({ id: raw.id, actions: raw.actions, exitGate: raw["exit-gate"] });
const rolesOf = (stage: RoleStage) => ROLES.filter((role) => hasRole(stage, role));

/** The roles each stage of the shipped stage lists has: the behaviour installations had when it was chosen by stage id. */
const EXPECTED: Record<string, StageRole[]> = { refinement: ["refinement"], planning: ["planning"], review: ["review"], deploy: ["deployment"] };

describe("the roles of the packaged stages", () => {
  test("AC-30.1: the packaged stage list gives the stages with those names the roles they had, and no other stage a role", async () => {
    const stages = (parse(await readFile(path.join(import.meta.dir, "../../examples/config/stages.yaml"), "utf8")) as Raw[]).map(stageOf);
    expect(Object.fromEntries(stages.map((stage) => [stage.id, rolesOf(stage)]).filter(([, roles]) => (roles as StageRole[]).length > 0))).toEqual(EXPECTED);
  });

  test("AC-30.2: the packaged legacy pipelines give the same roles", async () => {
    const pipelines = parse(await readFile(path.join(import.meta.dir, "../../src/config/legacy/pipelines.yaml"), "utf8")) as Record<string, { stages: Raw[] }>;
    expect(Object.keys(pipelines).length).toBeGreaterThan(0);
    for (const pipeline of Object.values(pipelines)) {
      const stages = pipeline.stages.map(stageOf);
      // This reference pipeline has no planning stage, as before: a return to planning has no destination in it.
      const present = Object.fromEntries(Object.entries(EXPECTED).filter(([id]) => stages.some((stage) => stage.id === id)));
      expect(Object.keys(present)).not.toContain("planning");
      expect(Object.fromEntries(stages.map((stage) => [stage.id, rolesOf(stage)]).filter(([, roles]) => (roles as StageRole[]).length > 0))).toEqual(present);
    }
  });
});

describe("a role follows the tasks, never the id", () => {
  const stages: RoleStage[] = [
    { id: "intake", actions: [{ task: "agent.run" }], exitGate: [{ task: "item.criteriaDefined" }] },
    { id: "test-design", actions: [{ task: "agent.run" }], exitGate: [{ task: "item.testPlanComplete" }] },
    { id: "review", actions: [{ id: "implement", task: "agent.run" }], exitGate: [{ task: "workspace.pushed" }] },
    { id: "inspect", actions: [{ task: "agent.run" }], exitGate: [{ task: "change.findingsResolved" }] },
    { id: "deploy", actions: [{ id: "verifyScript", task: "script.run" }], exitGate: [] },
    { id: "ship", actions: [{ id: "deployScript", task: "script.run" }], exitGate: [] },
  ];

  test("AC-1: a stage gets the role its tasks give it", () => {
    expect(stageWithRole(stages, "refinement")?.id).toBe("intake");
    expect(stageWithRole(stages, "planning")?.id).toBe("test-design");
    expect(stageWithRole(stages, "review")?.id).toBe("inspect");
    expect(stageWithRole(stages, "deployment")?.id).toBe("ship");
  });

  test("AC-13, AC-17, AC-23, AC-24 and AC-26: a stage named for a role without its tasks has no role", () => {
    expect(rolesOf(stages.find((stage) => stage.id === "review")!)).toEqual([]);
    expect(rolesOf(stages.find((stage) => stage.id === "deploy")!)).toEqual([]);
    expect(stageWithRole([{ id: "planning", actions: [{ task: "agent.run" }] }], "planning")).toBeUndefined();
  });

  test("a stage id the pipeline does not have, or a repository without a pipeline, has no role", () => {
    const config = { pipelines: { p: { stages } }, repositories: { app: { pipeline: "p" }, lone: {} } };
    expect(stageIdHasRole(config, "app", "inspect", "review")).toBe(true);
    expect(stageIdHasRole(config, "app", "review", "review")).toBe(false);
    expect(stageIdHasRole(config, "app", undefined, "review")).toBe(false);
    expect(stageIdHasRole(config, "lone", "inspect", "review")).toBe(false);
    expect(pipelineStages(config, "missing")).toEqual([]);
  });
});
