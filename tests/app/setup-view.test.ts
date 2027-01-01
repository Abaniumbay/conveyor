import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildSetup } from "../../src/app/setup-view";
import { loadConfig } from "../../src/config/load";
import { gateRoots } from "../../src/gates/files";
import { createTaskRegistry } from "../../src/tasks/catalogue";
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
    const setup = buildSetup(await reference(), "/home");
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
    const setup = buildSetup(withSecrets, "/home");
    expect(setup.repositories[0]).toMatchObject({ id: "service", pipeline: "stages", baseBranch: "main", source: "github", ci: "github-actions · required" });
    expect(setup.runners.flatMap((runner) => runner.agents)).toContain("kaveh");
    expect(setup.rules.map((group) => group.title)).toEqual(["Delivery", "Retries and timing", "Operator", "Labels", "Dashboard"]);
    const shown = JSON.stringify(setup);
    expect(shown).not.toContain("session-secret-value");
    expect(shown).not.toContain("token-value");
    expect(shown).not.toContain("API_TOKEN");
  });

  test("shows a legacy stage's run and checks", async () => {
    const setup = buildSetup(await loadConfig(path.resolve(import.meta.dir, "../fixtures/legacy-pipeline")), "/home");
    const refinement = setup.pipelines.flatMap((pipeline) => pipeline.stages).find((stage) => stage.id === "refinement")!;
    expect(refinement.retries).toBeNull();
    expect(refinement.actions[0]).toMatchObject({ task: "agent.run", agents: ["darya"] });
  });
});

/** A Conveyor home whose stages and repositories live in included files, with the given stage entries and repository overrides. */
async function gateHome(stages: { build: string; ship?: string }, alpha = "") {
  const home = await mkdtemp(path.join(tmpdir(), "conveyor-setup-gates-"));
  bases.push(home);
  await mkdir(path.join(home, "stages"), { recursive: true });
  await mkdir(path.join(home, "repositories"), { recursive: true });
  await mkdir(path.join(home, "scripts"), { recursive: true });
  await writeFile(path.join(home, "conveyor.yaml"), `
settings: { database: ${home}/db.sqlite, logs: ${home}/logs, workspaces: ${home}/ws, artifacts: ${home}/art }
labels:
  stageTemplate: "conveyor:{stage}"
  states: { done: conveyor:done }
  metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" }
sources:
  github: { type: github }
stages: !include stages/delivery.yaml
repositories: !include_dir_named repositories/
`);
  await writeFile(path.join(home, "stages/delivery.yaml"), `
- id: build
  concurrency: 1
${stages.build}
- id: ship
  name: Shipping
  concurrency: 1
  actions: [{ task: workspace.ensure }]
  exit-gate: [{ task: item.criteriaDefined }]
${stages.ship ?? ""}`);
  const repository = (name: string, extra: string) => `source: github\naddress: owner/${name}\nfolder: /tmp/${name}\n${extra}`;
  await writeFile(path.join(home, "repositories/alpha.yaml"), repository("alpha", alpha));
  await writeFile(path.join(home, "repositories/beta.yaml"), repository("beta", ""));
  return home;
}

const BUILD = `  actions: [{ task: workspace.ensure }]
  enter-gate:
    - { id: started, gate: "todos.js#started" }
    - { id: ready, gate: "todos.js#ready" }
  exit-gate:
    - { id: finished, gate: "todos.js#finished", with: { limit: 3 } }
    - { task: item.dependenciesMet, with: { after: ship } }
    - { id: custom, gate: "custom.js#check", onFail: { return: ship } }
    - { id: stopper, gate: "todos.js#stopper", onFail: { stop: done } }
    - { task: item.criteriaDefined }`;

async function gateSetup(home: string) {
  return buildSetup(await loadConfig(path.join(home, "conveyor.yaml"), createTaskRegistry(), { home }), home);
}

const stageOf = (setup: ReturnType<typeof buildSetup>, id: string) => setup.pipelines.flatMap((pipeline) => pipeline.stages).find((stage) => stage.id === id)!;

describe("buildSetup gates", () => {
  test("buildSetup lists each stage's enter and exit gates in order with id and kind", async () => {
    const home = await gateHome({ build: BUILD });
    const setup = await gateSetup(home);
    const build = stageOf(setup, "build");
    expect(build.enterGates.map((gate) => [gate.id, gate.kind])).toEqual([["started", "function"], ["ready", "function"]]);
    expect(build.exitGates.map((gate) => [gate.id, gate.kind])).toEqual([
      ["finished", "function"], ["item.dependenciesMet", "check"], ["custom", "function"], ["stopper", "function"], ["item.criteriaDefined", "check"],
    ]);
    expect(stageOf(setup, "ship").enterGates).toEqual([]);
    const byId = Object.fromEntries(build.exitGates.map((gate) => [gate.id, gate]));
    // Function gates: the reference as configured, the settings or none, and what a failure does (with the list's default).
    expect(byId.finished).toMatchObject({ name: "todos.js#finished", with: { limit: 3 }, onFail: "retries" });
    expect(build.enterGates[0]).toMatchObject({ name: "todos.js#started", with: null, onFail: "stops" });
    expect(byId.custom!.onFail).toBe("returns to Shipping");
    expect(byId.stopper!.onFail).toBe("stops");
    // Built-in checks: the catalogue's description, the settings or none, and the default failure.
    const definition = createTaskRegistry().get("item.dependenciesMet")!;
    expect(byId["item.dependenciesMet"]).toMatchObject({ name: "item.dependenciesMet", description: definition.description, with: { after: "ship" }, onFail: "retries", code: null });
    expect(byId["item.criteriaDefined"]).toMatchObject({ with: null, onFail: "retries" });
    expect(byId["item.criteriaDefined"]!.description).toBe(createTaskRegistry().get("item.criteriaDefined")!.description);
    // The packaged reference configuration: its stages keep their order and have separate lists.
    const packaged = buildSetup(await reference(), "/nonexistent-home");
    const refinement = stageOf(packaged, "refinement");
    expect(refinement.enterGates).toEqual([]);
    expect(refinement.exitGates.map((gate) => gate.id).slice(0, 3)).toEqual(["criteria", "criteriaCount", "labels"]);
  });

  test("shows the gate file the runtime would load, and the reason when there is none", async () => {
    const home = await gateHome({ build: `  actions: [{ task: workspace.ensure }]
  exit-gate:
    - { id: a, gate: "todos.js#finished" }
    - { id: b, gate: "cases.js#finished" }
    - { id: c, gate: "missing.js#check" }
    - { id: d, gate: "../outside.js#x" }
    - { task: item.criteriaDefined }` });
    const packagedRoot = gateRoots(home)[1]!;
    await mkdir(packagedRoot, { recursive: true });
    await writeFile(path.join(home, "scripts/todos.js"), "// operator version");
    await writeFile(path.join(packagedRoot, "todos.js"), "// packaged version");
    await writeFile(path.join(packagedRoot, "cases.js"), "// packaged only");
    const first = stageOf(await gateSetup(home), "build");
    const byId = Object.fromEntries(first.exitGates.map((gate) => [gate.id, gate]));
    expect(byId.a).toMatchObject({ code: "// operator version", codeProblem: null, gateFileNote: null });
    expect(byId.b).toMatchObject({ code: "// packaged only", gateFile: "scripts/cases.js" });
    expect(byId.b!.gateFileNote).toContain("replaces it");
    expect(byId.c).toMatchObject({ code: null });
    expect(byId.c!.codeProblem).toContain("no such gate file: missing.js");
    expect(byId.d!.code).toBeNull();
    expect(byId.d!.codeProblem).toContain("outside the scripts folder");
    expect(first.exitGates).toHaveLength(5);
    // Read when Setup is built: an edit shows in the next build.
    await writeFile(path.join(home, "scripts/todos.js"), "// edited");
    expect(stageOf(await gateSetup(home), "build").exitGates[0]!.code).toBe("// edited");
  });

  test("shows a repository's overridden gate values next to the pipeline's", async () => {
    const home = await gateHome({ build: BUILD }, `overrides:
  stages:
    build:
      exit-gate:
        finished: { with: { limit: 5 }, onFail: { return: ship } }
      enter-gate:
        started: { with: { level: 2 } }
`);
    const build = stageOf(await gateSetup(home), "build");
    const finished = build.exitGates.find((gate) => gate.id === "finished")!;
    expect(finished.with).toEqual({ limit: 3 });
    expect(finished.repositories).toEqual([{ repository: "alpha", with: { limit: 5 }, onFail: "returns to Shipping", file: "repositories/alpha.yaml" }]);
    expect(build.enterGates[0]!.repositories).toMatchObject([{ repository: "alpha", with: { level: 2 }, onFail: "stops" }]);
    expect(build.enterGates[1]!.repositories).toEqual([]);
    expect(build.exitGates.find((gate) => gate.id === "custom")!.repositories).toEqual([]);
    expect(JSON.stringify(build)).not.toContain("beta");
  });

  test("names the files to edit without any machine path", async () => {
    const home = await gateHome({ build: `  actions: [{ task: workspace.ensure }]
  exit-gate:
    - { id: finished, gate: "todos.js#finished" }
    - { id: b, gate: "cases.js#finished" }` }, `overrides: { stages: { build: { exit-gate: { finished: { with: { limit: 5 } } } } } }
`);
    await writeFile(path.join(home, "scripts/todos.js"), "// mine");
    await mkdir(gateRoots(home)[1]!, { recursive: true });
    await writeFile(path.join(gateRoots(home)[1]!, "cases.js"), "// packaged");
    const setup = await gateSetup(home);
    const [finished, cases] = stageOf(setup, "build").exitGates;
    expect(finished).toMatchObject({ file: "stages/delivery.yaml", gateFile: "scripts/todos.js" });
    expect(finished!.repositories[0]!.file).toBe("repositories/alpha.yaml");
    expect(cases).toMatchObject({ gateFile: "scripts/cases.js" });
    expect(cases!.gateFileNote).toContain("packaged file is used");
    const shown = JSON.stringify(setup);
    expect(shown).not.toContain(home);
    expect(shown).not.toContain(path.dirname(home) + path.sep);
    expect(shown).not.toContain("state/builtin");
  });
});
