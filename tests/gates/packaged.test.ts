import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkConfig } from "../../src/cli/commands/config";
import { runCli } from "../../src/cli/main";
import { builtinResolver } from "../../src/config/builtin";
import { loadConfig } from "../../src/config/load";
import { gateRoots } from "../../src/gates/files";
import { PLUGINS } from "../../src/plugins";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { InProcessGates } from "../support/in-process-gates";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** A home the way `conveyor init` makes it: the packaged defaults are included, and materialised when first read. */
async function packagedHome(): Promise<{ home: string; runtime: InProcessGates }> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-packaged-gates-"));
  directories.push(root);
  const home = path.join(root, "home");
  await writeFile(path.join(root, "password"), "correct horse battery staple\n");
  const out: string[] = [];
  const code = await runCli(["init", "--home", home, "--admin-username", "admin", "--admin-password-file", path.join(root, "password")], { out: (text) => out.push(text), err: (text) => out.push(text), environment: {}, interactive: false });
  expect({ code, out }).toEqual({ code: 0, out: expect.anything() });
  await mkdir(path.join(home, "config/repositories"), { recursive: true });
  await writeFile(path.join(home, "config/repositories/sample.yaml"), `source: github\naddress: owner/sample\nfolder: ${root}/repository\n`);
  const entrypoint = path.join(home, "config/conveyor.yaml");
  await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n  runners: 1\n", "settings:\n  runners: 1\n  containerRuntime: { engine: podman }\n"));
  await builtinResolver(path.join(home, "state/builtin"))("stages.yaml");
  return { home, runtime: new InProcessGates(gateRoots(home)) };
}

const criteria = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `AC-${index + 1}`, text: `criterion ${index + 1}`, manual: false }));
const many = (counts: number[], key: string) => counts.flatMap((count, index) => Array.from({ length: count }, (_, n) => ({ criterionId: `AC-${index + 1}`, id: `${key}${index}.${n}`, name: `t${n}`, file: "a.ts" })));
const todo = (status: string, text = status) => ({ id: text, text, status });

describe("packaged gates", () => {
  test("packaged criteria-count gate", async () => {
    const { runtime } = await packagedHome();
    const run = (count: number, max: number) => runtime.evaluate("criteria.js#perItem", { criteria: criteria(count) }, { max });
    expect(await run(15, 15)).toEqual({ kind: "passed", message: "" });
    const over = await run(16, 15);
    expect(over.kind).toBe("failed");
    for (const text of ["16", "15", "Merge or drop criteria", "split the item into children that can each be delivered on their own", "reject the item"]) expect(over.message).toContain(text);
    const custom = await run(3, 2);
    expect(custom.kind).toBe("failed");
    expect(custom.message).toContain("3 acceptance criteria; the limit is 2");
    expect((await runtime.evaluate("criteria.js#perItem", { criteria: [] }, {})).kind).toBe("error");
  });

  test("packaged per-criterion gates and their wiring", async () => {
    const { home, runtime } = await packagedHome();
    const planning = { testPlan: { cases: many([6, 5, 7], "c"), constraints: {} } };
    const implementation = { linkedTests: [6, 5, 7].map((count, index) => ({ criterionId: `AC-${index + 1}`, manual: false, tests: many([count], "t").map(({ name, file }) => ({ name, file })) })) };
    for (const [reference, context] of [["cases.js#perCriterion", planning], ["tests.js#perCriterion", implementation]] as const) {
      const result = await runtime.evaluate(reference, context, { max: 5 });
      expect(result.kind).toBe("failed");
      expect(result.message).toContain("AC-1 has 6");
      expect(result.message).toContain("AC-3 has 7");
      expect(result.message).not.toContain("AC-2");
      expect(result.message).toContain("limit 5");
      expect((await runtime.evaluate(reference, context, { max: 7 })).kind).toBe("passed");
    }

    const config = await loadConfig(path.join(home, "config/conveyor.yaml"), createTaskRegistry(), { home, plugins: PLUGINS });
    const stages = new Map(config.plans[0]!.stages.map((stage) => [stage.id, stage]));
    const gates = (stage: string) => stages.get(stage)!.exitGate.filter((task) => task.gate !== undefined).map((task) => [task.gate, task.with]);
    expect(gates("refinement")).toEqual([["criteria.js#perItem", { max: 15 }]]);
    expect(gates("planning")).toEqual([["cases.js#perCriterion", { max: 5 }]]);
    expect(gates("implementation")).toEqual([["todos.js#finished", { maxOpen: 9 }], ["tests.js#perCriterion", { max: 5 }]]);
    // The built-in checks stay, ahead of the function gates' neighbours.
    expect(stages.get("implementation")!.exitGate.map((task) => task.id)).toEqual(expect.arrayContaining(["pushed", "criteriaSynced", "criterionTests", "baseTestsFailed"]));
    expect(stages.get("refinement")!.exitGate.map((task) => task.id)).toEqual(expect.arrayContaining(["criteria", "labels", "outputs", "breakdownPlan", "dependencies"]));
    expect(await checkConfig(path.join(home, "config/conveyor.yaml"), undefined, home)).toContain("Configuration is valid");
  });

  test("packaged todo gate", async () => {
    const { runtime } = await packagedHome();
    const run = (todos: unknown[], maxOpen = 9) => runtime.evaluate("todos.js#finished", { todos }, { maxOpen });
    const none = await run([]);
    expect(none).toEqual({ kind: "failed", message: "Write a todo list first." });
    const some = await run([todo("done", "a"), todo("pending", "b"), todo("in_progress", "c"), todo("done", "d"), todo("skipped", "e")]);
    expect(some).toEqual({ kind: "failed", message: "Finish these todos: b, c" });
    const nine = await run(Array.from({ length: 9 }, (_, index) => todo("pending", `open-${index}`)));
    expect(nine.message).toContain("open-0");
    expect(nine.message).toContain("open-8");
    const ten = await run(Array.from({ length: 10 }, (_, index) => todo("pending", `open-${index}`)));
    expect(ten).toEqual({ kind: "failed", message: "10 open todos; the limit is 9." });
    expect((await run([todo("pending", "x"), todo("in_progress", "y")], 1)).message).toBe("2 open todos; the limit is 1.");
    expect((await run([todo("done"), todo("done", "b")])).kind).toBe("passed");
    expect((await run([todo("done"), todo("skipped", "b")])).kind).toBe("passed");
  });
});
