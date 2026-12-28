import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";

import { loadConfig } from "../../src/config/load";
import { hasRole, pipelineStages, stageIdHasRole, stageWithRole, type RoleStage, type StageRole } from "../../src/config/stage-roles";

const ROLES: StageRole[] = ["review", "planning", "refinement", "deployment"];
type Raw = { id: string; actions?: Array<{ id?: string; task: string }>; "exit-gate"?: Array<{ task: string }> };
const stageOf = (raw: Raw): RoleStage => ({ id: raw.id, actions: raw.actions, exitGate: raw["exit-gate"] });
const rolesOf = (stage: RoleStage, stages: readonly RoleStage[]) => ROLES.filter((role) => hasRole(stage, role, stages));

/** The roles each stage of the shipped stage lists has: the behaviour installations had when it was chosen by stage id. */
const EXPECTED: Record<string, StageRole[]> = { refinement: ["refinement"], planning: ["planning"], review: ["review"], deploy: ["deployment"] };

describe("the roles of the packaged stages", () => {
  test("AC-30.1: the packaged stage list gives the stages with those names the roles they had, and no other stage a role", async () => {
    const stages = (parse(await readFile(path.join(import.meta.dir, "../../examples/config/stages.yaml"), "utf8")) as Raw[]).map(stageOf);
    expect(Object.fromEntries(stages.map((stage) => [stage.id, rolesOf(stage, stages)]).filter(([, roles]) => (roles as StageRole[]).length > 0))).toEqual(EXPECTED);
  });

  test("AC-30.2: the packaged legacy pipelines give the same roles", async () => {
    const pipelines = parse(await readFile(path.join(import.meta.dir, "../../src/config/legacy/pipelines.yaml"), "utf8")) as Record<string, { stages: Raw[] }>;
    expect(Object.keys(pipelines).length).toBeGreaterThan(0);
    for (const pipeline of Object.values(pipelines)) {
      const stages = pipeline.stages.map(stageOf);
      // This reference pipeline has no planning stage, as before: a return to planning has no destination in it.
      const present = Object.fromEntries(Object.entries(EXPECTED).filter(([id]) => stages.some((stage) => stage.id === id)));
      expect(Object.keys(present)).not.toContain("planning");
      expect(Object.fromEntries(stages.map((stage) => [stage.id, rolesOf(stage, stages)]).filter(([, roles]) => (roles as StageRole[]).length > 0))).toEqual(present);
    }
  });
});

describe("a role follows the tasks, never the id", () => {
  const stages: RoleStage[] = [
    { id: "intake", actions: [{ task: "agent.run" }], exitGate: [{ task: "item.criteriaDefined" }] },
    { id: "test-design", actions: [{ task: "agent.run" }], exitGate: [{ task: "item.testPlanComplete" }] },
    { id: "review", actions: [{ id: "implement", task: "agent.run" }], exitGate: [{ task: "workspace.pushed" }] },
    { id: "inspect", actions: [{ task: "agent.run" }], exitGate: [{ task: "change.findingsResolved" }] },
    { id: "land", actions: [{ id: "merge", task: "change.merge" }], exitGate: [] },
    { id: "ship", actions: [{ id: "publishRelease", task: "script.run" }], exitGate: [{ task: "script.succeeded" }] },
    { id: "deploy", actions: [{ id: "verifyScript", task: "script.run" }], exitGate: [{ task: "script.succeeded" }] },
  ];

  test("AC-1: a stage gets the role its tasks give it, whatever its step ids", () => {
    expect(stageWithRole(stages, "refinement")?.id).toBe("intake");
    expect(stageWithRole(stages, "planning")?.id).toBe("test-design");
    expect(stageWithRole(stages, "review")?.id).toBe("inspect");
    expect(stageWithRole(stages, "deployment")?.id).toBe("ship");
  });

  test("AC-13, AC-17, AC-23, AC-24 and AC-26: a stage named for a role without its tasks has no role", () => {
    expect(rolesOf(stages.find((stage) => stage.id === "review")!, stages)).toEqual([]);
    expect(rolesOf(stages.find((stage) => stage.id === "deploy")!, stages)).toEqual([]);
    expect(stageWithRole([{ id: "planning", actions: [{ task: "agent.run" }] }], "planning")).toBeUndefined();
  });

  test("a findings check that only runs as an action does not make a review stage; the review decision is the exit gate's", () => {
    const early: RoleStage = { id: "inspect", actions: [{ task: "change.findingsResolved" }], exitGate: [{ task: "workspace.pushed" }] };
    expect(hasRole(early, "review")).toBe(false);
    expect(hasRole({ ...early, exitGate: [{ task: "change.findingsResolved" }] }, "review")).toBe(true);
  });

  test("an unchanged packaged deployment keeps the role next to other scripts, whatever its recovery", () => {
    const script = (id: string, step: string, recovery: string): RoleStage & { actions: Array<{ id: string; task: string; with: object }> } =>
      ({ id, actions: [{ id: step, task: "script.run", with: { recovery } }], exitGate: [{ task: "script.succeeded" }] });
    const land: RoleStage = { id: "land", actions: [{ task: "change.merge" }] };
    const deployed = script("rollout", "deployScript", "replay-safe");
    expect(stageWithRole([land, script("preflight", "preflightScript", "replay-safe"), deployed], "deployment")?.id).toBe("rollout");
    expect(stageWithRole([land, deployed, script("notify", "notifyScript", "reconcile")], "deployment")?.id).toBe("rollout");
  });

  test("a pipeline with no merge stage has no deployment stage", () => {
    expect(stageWithRole(stages.filter((stage) => stage.id !== "land"), "deployment")).toBeUndefined();
  });

  test("a stage id the pipeline does not have, or a repository without a pipeline, has no role", () => {
    const config = { pipelines: { p: { stages } }, repositories: { app: { pipeline: "p" }, lone: {} } };
    expect(stageIdHasRole(config, "app", "inspect", "review")).toBe(true);
    expect(stageIdHasRole(config, "app", "ship", "deployment")).toBe(true);
    expect(stageIdHasRole(config, "app", "deploy", "deployment")).toBe(false);
    expect(stageIdHasRole(config, "app", "review", "review")).toBe(false);
    expect(stageIdHasRole(config, "app", undefined, "review")).toBe(false);
    expect(stageIdHasRole(config, "lone", "inspect", "review")).toBe(false);
    expect(pipelineStages(config, "missing")).toEqual([]);
  });
});

describe("an installation on the packaged legacy pipelines", () => {
  test("AC-30.2: an installation on the packaged legacy pipelines, loaded unchanged, keeps its roles the loaded pipeline gives review, deployment and refinement to the stages that had them, and has no planning stage to return to", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "stage-roles-legacy-"));
    try {
      const folder = path.join(root, "repo");
      await mkdir(folder, { recursive: true });
      const example = parse(await readFile(path.join(import.meta.dir, "../../examples/local/repositories.example.yaml"), "utf8")) as { repositories: Record<string, object> };
      const entrypoint = path.join(root, "conveyor.yaml");
      await writeFile(entrypoint, [
        stringify({
          settings: { database: path.join(root, "db.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "wt"), artifacts: path.join(root, "art"), image: { reference: "example.com/app:1" } },
          repositories: { app: { ...example.repositories.service, address: "owner/app", folder, pipeline: "delivery" } },
        }),
        "pipelines: !include builtin:pipelines.yaml",
        ...["providers", "harnesses", "agents"].map((section) => `${section}: !include builtin:${section}.yaml`), "",
      ].join("\n"));
      const config = await loadConfig(entrypoint, undefined, { home: root });
      const stages = pipelineStages(config, "app");
      expect(stages.length).toBeGreaterThan(0);
      const roles = (role: StageRole) => stages.filter((stage) => hasRole(stage, role, stages)).map((stage) => stage.id);
      expect(roles("review")).toEqual(["review"]);
      expect(roles("deployment")).toEqual(["deploy"]);
      expect(roles("refinement")).toEqual(["refinement"]);
      // As before, this pipeline has no planning stage: a return to planning has no destination in it.
      expect(roles("planning")).toEqual([]);
      expect(stageIdHasRole(config, "app", "review", "review")).toBe(true);
      expect(stageIdHasRole(config, "app", "verify", "deployment")).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
