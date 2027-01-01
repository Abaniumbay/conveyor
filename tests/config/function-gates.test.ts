import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkConfig } from "../../src/cli/commands/config";
import { loadConfig } from "../../src/config/load";
import { defineGroup, pass, TaskRegistry, type TaskDefinition } from "../../src/tasks/contract";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const def = (input: Partial<TaskDefinition> & Pick<TaskDefinition, "name" | "kind">): TaskDefinition =>
  ({ description: "", reads: [], writes: [], invalidates: [], run: () => pass(), ...input });

function registry(): TaskRegistry {
  const r = new TaskRegistry();
  r.register(defineGroup("item", [def({ name: "item.load", kind: "load", writes: ["item"] })]));
  r.register(defineGroup("demo", [def({ name: "demo.act", kind: "act", reads: ["item"] }), def({ name: "demo.gate", kind: "check", reads: ["item"] })]));
  return r;
}

/** A home with a configuration whose one stage has the given exit-gate entries. */
async function home(entries: string | ((root: string) => string), extra = ""): Promise<{ root: string; file: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-function-gates-"));
  directories.push(root);
  await mkdir(path.join(root, "scripts"), { recursive: true });
  const exitGate = typeof entries === "function" ? entries(root) : entries;
  const file = path.join(root, "conveyor.yaml");
  await writeFile(file, `
settings: { database: ${root}/db.sqlite, logs: ${root}/logs, workspaces: ${root}/ws, artifacts: ${root}/art }
labels:
  stageTemplate: "conveyor:{stage}"
  states: { done: conveyor:done }
  metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" }
sources:
  github: { type: github }
stages:
  - id: build
    concurrency: 1
${extra}    actions: [{ task: demo.act }]
    exit-gate: ${exitGate}
repositories:
  sample:
    source: github
    address: owner/sample
    folder: /tmp/sample
`);
  return { root, file };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected a failure");
}

describe("function gate entries", () => {
  test("invalid function gate entries are configuration errors", async () => {
    const bad: Array<[string, string, string]> = [
      ["[{ id: a, task: demo.gate, gate: 'x.js#f' }]", "exit-gate", 'either "task" or "gate", not both'],
      ["[{ id: a }]", "exit-gate", 'must name a "task" or a "gate"'],
      ["[{ id: a, gate: 'x.js' }]", "exit-gate", "<file>#<function>"],
      ["[{ id: a, gate: '#f' }]", "exit-gate", "<file>#<function>"],
      ["[{ id: a, gate: 'x.js#' }]", "exit-gate", "<file>#<function>"],
      ["[{ task: demo.gate }, { id: a, task: demo.gate }, { id: a, gate: 'x.js#f' }]", "exit-gate", 'duplicate instance id "a"'],
      ["[{ task: demo.gate, id: a }]\n    enter-gate: [{ id: e, task: demo.gate }]", "enter-gate", "names a \"gate\""],
    ];
    for (const [entries, list, message] of bad) {
      const { file } = await home(entries);
      const text = await failure(loadConfig(file, registry()));
      expect({ entries, found: text.includes(message) && text.includes(`stages.0.${list}.`) }).toEqual({ entries, found: true });
    }
    const { file } = await home("[{ task: demo.gate }, { id: a, gate: 'x.js#f', with: { n: 1 } }]");
    const config = await loadConfig(file, registry());
    expect(config.plans[0]!.stages[0]!.exitGate.map((task) => [task.id, task.gate, task.with])).toEqual([["demo.gate", undefined, {}], ["a", "x.js#f", { n: 1 }]]);
  });

  const STAGE_GATES = "[{ id: ok, gate: 'todos.js#finished' }, { id: ts, gate: 'tests.ts#perCriterion' }, { id: no-file, gate: 'missing.js#x' }, { id: no-export, gate: 'todos.js#nope' }, { id: ts-gone, gate: 'tests.ts#gone' }]";

  test("config check reports gates whose file or export is missing", async () => {
    const { root, file } = await home(STAGE_GATES);
    await writeFile(path.join(root, "scripts/todos.js"), "export function finished() { return { pass: true }; }\nexport const open = () => ({ pass: true });");
    await writeFile(path.join(root, "scripts/tests.ts"), "export function perCriterion(context: unknown): { pass: boolean } { return { pass: context !== null }; }");
    const message = await failure(checkConfig(file, registry(), root));
    expect(message).toContain('stage "build", gate "no-file"');
    expect(message).toContain("no such gate file");
    expect(message).toContain('stage "build", gate "no-export"');
    expect(message).toContain("todos.js does not export nope");
    expect(message).toContain('stage "build", gate "ts-gone"');
    expect(message).toContain("tests.ts does not export gone");
    expect(message).not.toContain('gate "ok"');
    expect(message).not.toContain('gate "ts"');

    const valid = await home("[{ id: ok, gate: 'todos.js#finished' }, { id: open, gate: 'todos.js#open' }, { id: ts, gate: 'tests.ts#perCriterion' }]");
    await writeFile(path.join(valid.root, "scripts/todos.js"), "export function finished() { return { pass: true }; }\nexport const open = () => ({ pass: true });");
    await writeFile(path.join(valid.root, "scripts/tests.ts"), "export function perCriterion(): { pass: boolean } { return { pass: true }; }");
    expect(await checkConfig(valid.file, registry(), valid.root)).toContain("Configuration is valid");
  });

  test("config check refuses gate paths that resolve outside the scripts folder", async () => {
    const config = await home((root) => `[{ id: dots, gate: '../outside.js#f' }, { id: absolute, gate: '${path.join(root, "outside.js")}#f' }, { id: link, gate: 'link.js#f' }, { id: linkdir, gate: 'linkdir/x.js#f' }, { id: fine, gate: 'ok.js#f' }]`);
    await writeFile(path.join(config.root, "scripts/ok.js"), "export const f = () => ({ pass: true });");
    await writeFile(path.join(config.root, "outside.js"), "export const f = () => ({ pass: true });");
    await mkdir(path.join(config.root, "elsewhere"));
    await writeFile(path.join(config.root, "elsewhere/x.js"), "export const f = () => ({ pass: true });");
    await symlink("../outside.js", path.join(config.root, "scripts/link.js"));
    await symlink("../elsewhere", path.join(config.root, "scripts/linkdir"));
    const message = await failure(checkConfig(config.file, registry(), config.root));
    for (const id of ["dots", "absolute", "link", "linkdir"]) {
      expect(message).toContain(`gate "${id}"`);
    }
    expect(message.match(/outside the scripts folder/g)).toHaveLength(4);
    expect(message).not.toContain('gate "fine"');
  });
});
