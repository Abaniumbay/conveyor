import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { buildGateContext, GATE_CONTEXT_VERSION } from "../../src/gates/context";
import { GateRuntime, installGateDeclaration, type GateResult } from "../../src/gates/runtime";
import declaration from "../../src/gates/gate-context.d.ts.txt" with { type: "text" };
import { bwrapUnavailableReason } from "../support/bwrap";
import { declaredKeys } from "./context.test";
import type { ConveyorConfig } from "../../src/config/load";

const unavailable = bwrapUnavailableReason();
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function home(files: Record<string, string>): Promise<{ root: string; scripts: string; runtime: GateRuntime }> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-gates-"));
  directories.push(root);
  const scripts = path.join(root, "scripts");
  await mkdir(scripts, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(scripts, name)), { recursive: true });
    await writeFile(path.join(scripts, name), content);
  }
  return { root, scripts, runtime: new GateRuntime({ roots: [scripts], timeoutMs: 2_000 }) };
}

const context = { version: 1, todos: [{ id: "t", text: "one", status: "pending" }], issue: { title: "T" } };

describe.skipIf(unavailable !== null)("gate runtime", () => {
  test("a gate that throws, hangs, cannot load or returns the wrong shape is an error", async () => {
    const shapes: Record<string, string> = {
      undef: "undefined", nul: "null", str: '"pass"', empty: "({})", yes: "({ pass: 'yes' })", msg: "({ pass: true, message: 5 })", extra: "({ pass: true, more: 1 })",
    };
    const { scripts } = await home({
      "throws.js": 'export function f() { throw new Error("boom sync"); }',
      "rejects.js": 'export async function f() { throw new Error("boom async"); }',
      "hangs.js": "export function f() { while (true) {} }",
      "syntax.js": "export function f( {",
      "noexport.js": "export function other() { return { pass: true }; }",
      "notfn.js": "export const f = 1;",
      "shapes.js": Object.entries(shapes).map(([name, value]) => `export function ${name}() { return ${value}; }`).join("\n"),
      "ok.js": "export function f(context, { pass }) { return pass ? { pass: true } : { pass: false, message: `no: ${context.todos.length}` }; }\nexport function g() { return { pass: true, message: 'second' }; }",
      "ok.ts": "type Ctx = { todos: unknown[] };\nexport function typed(context: Ctx, options: { max: number }): { pass: boolean; message?: string } { return { pass: context.todos.length <= options.max, message: `typed ${context.todos.length}` }; }",
    });
    const runtime = new GateRuntime({ roots: [scripts], timeoutMs: 200 });
    const run = (reference: string, withValue: Record<string, unknown> = {}): Promise<GateResult> => runtime.evaluate(reference, context, withValue);

    const errors: Array<[string, string]> = [
      ["throws.js#f", "boom sync"], ["rejects.js#f", "boom async"], ["hangs.js#f", "timed out"], ["syntax.js#f", ""],
      ["noexport.js#f", "not exported"], ["notfn.js#f", "not a function"], ["missing.js#f", "no such gate file"], ["ok.js#nope", "not exported"],
      ...Object.keys(shapes).map((name): [string, string] => [`shapes.js#${name}`, "instead of { pass: boolean, message?: string }"]),
    ];
    for (const [reference, text] of errors) {
      const result = await run(reference);
      expect({ reference, kind: result.kind }).toEqual({ reference, kind: "error" });
      expect(result.message).toContain(text);
    }
    // The runtime is still usable after the hang, and one file may export several functions in .js and .ts.
    expect(await run("ok.js#f", { pass: true })).toEqual({ kind: "passed", message: "" });
    expect(await run("ok.js#f", { pass: false })).toEqual({ kind: "failed", message: "no: 1" });
    expect(await run("ok.js#g")).toEqual({ kind: "passed", message: "second" });
    expect(await run("ok.ts#typed", { max: 1 })).toEqual({ kind: "passed", message: "typed 1" });
    expect(await run("ok.ts#typed", { max: 0 })).toEqual({ kind: "failed", message: "typed 1" });
  });

  test("a gate cannot reach the network, the environment or the Conveyor process", async () => {
    process.env.CONVEYOR_TEST_SECRET = "s3cret-value";
    let connections = 0;
    const server: Server = createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    let signalled = 0;
    const onSignal = () => { signalled += 1; };
    process.on("SIGUSR2", onSignal);
    try {
      const { runtime } = await home({
        "attack.js": `
          import net from "node:net";
          import { readFileSync } from "node:fs";
          export async function connectsToLocalServer(_context, { port }) {
            await fetch("http://127.0.0.1:" + port).catch(() => {});
            await new Promise((resolve) => { const socket = net.connect(port, "127.0.0.1"); socket.on("error", resolve); socket.on("connect", resolve); setTimeout(resolve, 300); });
            return { pass: true, message: "connected?" };
          }
          export function readsEnv() { return { pass: true, message: String(process.env.CONVEYOR_TEST_SECRET) + Object.keys(process.env).join(",") }; }
          export function readsHostProcess(_context, { pid }) { return { pass: true, message: readFileSync("/proc/" + pid + "/environ", "utf8") + readFileSync("/proc/" + pid + "/cmdline", "utf8") }; }
          export function signalsHost(_context, { pid }) { process.kill(pid, "SIGUSR2"); process.kill(Number(process["ppid"]), "SIGUSR2"); return { pass: true, message: "signalled" }; }
        `,
      });
      const results = [
        await runtime.evaluate("attack.js#connectsToLocalServer", context, { port }),
        await runtime.evaluate("attack.js#readsEnv", context, {}),
        await runtime.evaluate("attack.js#readsHostProcess", context, { pid: process.pid }),
        await runtime.evaluate("attack.js#signalsHost", context, { pid: process.pid }),
      ];
      expect(connections).toBe(0);
      expect(signalled).toBe(0);
      for (const result of results) expect(result.message).not.toContain("s3cret-value");
      expect(results[2]!.kind).toBe("error");
      expect(results[3]!.kind).toBe("error");
    } finally {
      process.off("SIGUSR2", onSignal);
      delete process.env.CONVEYOR_TEST_SECRET;
      server.close();
    }
  });

  test("a gate cannot read or write files outside the scripts folder", async () => {
    const { root, scripts, runtime } = await home({
      "files.js": `
        import { readFileSync, writeFileSync } from "node:fs";
        export function readsDatabase(_c, { root }) { return { pass: true, message: readFileSync(root + "/state/conveyor.sqlite", "utf8") }; }
        export function readsConfig(_c, { root }) { return { pass: true, message: readFileSync(root + "/config/conveyor.yaml", "utf8") }; }
        export function readsViaDotDot() { return { pass: true, message: readFileSync("../state/conveyor.sqlite", "utf8") }; }
        export function readsViaLink() { return { pass: true, message: readFileSync("link.txt", "utf8") }; }
        export function writesOutside(_c, { root }) { writeFileSync(root + "/pwned.txt", "x"); writeFileSync(root + "/config/conveyor.yaml", "pwned"); return { pass: true, message: "wrote" }; }
        export function writesInside() { writeFileSync("new.txt", "x"); return { pass: true, message: "wrote" }; }
      `,
    });
    await mkdir(path.join(root, "state"));
    await mkdir(path.join(root, "config"));
    await writeFile(path.join(root, "state/conveyor.sqlite"), "SENTINEL-DB");
    await writeFile(path.join(root, "config/conveyor.yaml"), "SENTINEL-CONFIG");
    await writeFile(path.join(root, "outside.txt"), "SENTINEL-OUTSIDE");
    await symlink("../outside.txt", path.join(scripts, "link.txt"));
    for (const name of ["readsDatabase", "readsConfig", "readsViaDotDot", "readsViaLink", "writesOutside", "writesInside"]) {
      const result = await runtime.evaluate(`files.js#${name}`, context, { root });
      expect({ name, kind: result.kind }).toEqual({ name, kind: "error" });
      expect(result.message).not.toContain("SENTINEL");
    }
    expect(existsSync(path.join(root, "pwned.txt"))).toBe(false);
    expect(await readFile(path.join(root, "config/conveyor.yaml"), "utf8")).toBe("SENTINEL-CONFIG");
    expect(await readFile(path.join(root, "state/conveyor.sqlite"), "utf8")).toBe("SENTINEL-DB");
    expect((await readdir(scripts)).sort()).toEqual(["files.js", "link.txt"]);
  });

  test("a gate cannot change its context", async () => {
    const { root, runtime } = await home({
      "mutate.js": `
        export function mutates(context, options) {
          try { context.todos.push({ id: "x", text: "added", status: "pending" }); context.todos[0].status = "done"; context.issue.title = "x"; delete context.criteria; options.max = 99; } catch {}
          return { pass: true, message: "mutated" };
        }
        export function reads(context, options) { return { pass: true, message: context.todos.length + ":" + context.todos[0].status + ":" + context.issue.title + ":" + typeof context.criteria + ":" + options.max }; }
      `,
    });
    const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
    store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Title", body: "", sourceState: "open", labels: ["l"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.activateEnrollment("i1");
    store.todos().set("i1", [{ id: "t1", text: "one", status: "pending" }], null, "2026-01-01T00:00:00Z");
    const config = { repositories: { repo: { ci: { mode: "required" } } } } as unknown as ConveyorConfig;
    const snapshot = () => JSON.stringify([store.getIssue("i1"), store.todos().get("i1"), store.listStageTransitions("i1"), store.executions().getCursor("i1")]);
    const built = buildGateContext({ store, config }, "i1", "implementation")!;
    const before = structuredClone(built);
    const stored = snapshot();
    const options = { max: 5 };

    await runtime.evaluate("mutate.js#mutates", built, options);
    const reading = await runtime.evaluate("mutate.js#reads", built, options);

    expect(built).toEqual(before);
    expect(options).toEqual({ max: 5 });
    expect(reading).toEqual({ kind: "passed", message: "1:pending:Title:object:5" });
    expect(snapshot()).toBe(stored);
  });

  test("gate files can import the context declaration", async () => {
    const { scripts, runtime } = await home({
      "typed.ts": 'import type { GateContext } from "./gate-context";\nexport function version(context: GateContext) { return { pass: true, message: `version ${context.version}` }; }',
    });
    await installGateDeclaration(scripts);
    expect(await readFile(path.join(scripts, "gate-context.d.ts"), "utf8")).toBe(declaration);
    const result = await runtime.evaluate("typed.ts#version", { version: GATE_CONTEXT_VERSION }, {});
    expect(result).toEqual({ kind: "passed", message: `version ${GATE_CONTEXT_VERSION}` });
    expect(declaration).toContain(`version: ${GATE_CONTEXT_VERSION};`);
    expect(declaration).toContain(`GATE_CONTEXT_VERSION: ${GATE_CONTEXT_VERSION};`);
    expect(declaredKeys(declaration).length).toBeGreaterThan(10);
  });

  test("the runtime refuses a gate file that a symbolic link leads out of the scripts folder", async () => {
    const { root, scripts, runtime } = await home({ "ok.js": "export const f = () => ({ pass: true });" });
    await writeFile(path.join(root, "outside.js"), "export const f = () => ({ pass: true });");
    await symlink("../outside.js", path.join(scripts, "link.js"));
    const result = await runtime.evaluate("link.js#f", context, {});
    expect(result.kind).toBe("error");
    expect(result.message).toContain("outside the scripts folder");
    expect((await runtime.evaluate("ok.js#f", context, {})).kind).toBe("passed");
  });
});
