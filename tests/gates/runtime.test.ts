import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { buildGateContext, GATE_CONTEXT_VERSION } from "../../src/gates/context";
import { GateRuntime, installGateDeclaration, type GateResult } from "../../src/gates/runtime";
import declaration from "../../src/gates/gate-context.d.ts.txt" with { type: "text" };
import { fakeEngines, IMAGE, mountsOf, valueOf, variableArguments } from "../support/fake-container-engine";
import { declaredKeys } from "./context.test";
import type { ConveyorConfig } from "../../src/config/load";

const directories: string[] = [];
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const image = { reference: IMAGE, pull: "missing" as const };

async function home(files: Record<string, string>, options: { timeoutMs?: number; runtime?: boolean; image?: boolean } = {}) {
  const engines = await fakeEngines(cleanups);
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-gates-"));
  directories.push(root);
  const scripts = path.join(root, "scripts");
  await mkdir(scripts, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(scripts, name)), { recursive: true });
    await writeFile(path.join(scripts, name), content);
  }
  const runtime = new GateRuntime({
    roots: [scripts], timeoutMs: options.timeoutMs ?? 2_000, graceMs: 2_000,
    ...(options.runtime === false ? {} : { runtime: { engine: "podman" as const } }),
    ...(options.image === false ? {} : { image }),
  });
  return { root, scripts, runtime, engines };
}

/** What the runner in the container prints: the answer of a gate that returned `value`. */
const answers = (value: unknown) => `printf '%s' '${JSON.stringify({ ok: true, returned: { value } })}'`;

const context = { version: 1, todos: [{ id: "t", text: "one", status: "pending" }], issue: { title: "T" } };

describe("gate runtime", () => {
  test("AC-4.1: a gate starts in a container with no network and no environment and only its scripts and the runner mounted", async () => {
    process.env.CONVEYOR_TEST_SECRET = "s3cret-value";
    try {
      const { scripts, runtime, engines } = await home({ "ok.js": "export const f = () => ({ pass: true });" });
      await engines.behave(`cat > /dev/null\n${answers({ pass: false, message: "no: 1" })}\n`);
      const result = await runtime.evaluate("ok.js#f", context, { max: 1 });
      expect(result).toEqual({ kind: "failed", message: "no: 1" });
      const [argv] = await engines.runs();
      expect(valueOf(argv!, "--network")).toBe("none");
      expect(variableArguments(argv!)).toEqual([]);
      expect(await engines.env(1)).toEqual({});
      expect(valueOf(argv!, "--name")).toMatch(/^conveyor-gate-[0-9a-f]{12}$/);
      expect(argv!).toContain(IMAGE);
      expect(mountsOf(argv!).map((mount) => [mount.target, mount.readOnly])).toEqual([[scripts, true], [expect.stringMatching(/bun/), true]]);
      expect(mountsOf(argv!)[0]!.source).toBe(scripts);
      expect(await engines.holders()).toEqual([]);
      expect(await engines.bwrap()).toBe("");
      const input = JSON.parse(await engines.stdin(1)) as Record<string, unknown>;
      expect(input).toMatchObject({ name: "ok.js", fn: "f", context, with: { max: 1 } });
      expect(JSON.stringify(argv)).not.toContain("s3cret-value");
      expect(engines.containers()).toEqual([]);
    } finally {
      delete process.env.CONVEYOR_TEST_SECRET;
    }
  });

  test("AC-4.2: a gate that runs past its time limit is an error and its container is removed by name", async () => {
    const { runtime, engines } = await home({ "hangs.js": "export function f() { while (true) {} }" }, { timeoutMs: 300 });
    await engines.behave("cat > /dev/null\nexec sleep 30\n");
    const started = Date.now();
    const result = await runtime.evaluate("hangs.js#f", context, {});
    expect(result.kind).toBe("error");
    expect(result.message).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(5_000);
    const [argv] = await engines.runs();
    const name = valueOf(argv!, "--name")!;
    expect((await engines.calls()).some((call) => new RegExp(`^podman rm .*${name}$`).test(call))).toBe(true);
    expect(engines.containers()).toEqual([]);
    // A clean run afterwards is not removed by name again.
    await engines.behave(`cat > /dev/null\n${answers({ pass: true })}\n`);
    const before = (await engines.calls()).filter((call) => call.startsWith("podman rm ")).length;
    expect((await runtime.evaluate("hangs.js#f", context, {})).kind).toBe("passed");
    expect((await engines.calls()).filter((call) => call.startsWith("podman rm ")).length).toBe(before);
  });

  test("a gate that throws, cannot load or returns the wrong shape is an error", async () => {
    const { runtime, engines } = await home({ "a.js": "export const f = () => ({ pass: true });" });
    const wrong = ["undefined", "null", '"pass"', "{}", '{"pass":"yes"}', '{"pass":true,"message":5}', '{"pass":true,"more":1}'];
    const failures: Array<[string, string]> = [
      ...wrong.map((json): [string, string] => [`printf '%s' '${JSON.stringify({ ok: true, returned: json === "undefined" ? { none: true } : { value: JSON.parse(json) } })}'`, json === "undefined" ? "returned nothing" : "instead of { pass: boolean, message?: string }"]),
      [`printf '%s' '${JSON.stringify({ ok: false, error: "boom sync" })}'`, "boom sync"],
      [`printf '%s' '${JSON.stringify({ ok: false, error: "function nope is not exported by a.js" })}'`, "not exported"],
      ["echo 'SyntaxError: bad' >&2; exit 1", "stopped without an answer (exit 1): SyntaxError: bad"],
      ["printf '%s' 'not json'", "stopped without an answer"],
    ];
    for (const [shell, text] of failures) {
      await engines.behave(`cat > /dev/null\n${shell}\n`);
      const result = await runtime.evaluate("a.js#f", context, {});
      expect({ shell, kind: result.kind }).toEqual({ shell, kind: "error" });
      expect(result.message).toContain(text);
    }
    for (const reference of ["missing.js#f", "a.js", "a.js#"]) expect((await runtime.evaluate(reference, context, {})).kind).toBe("error");
    expect((await runtime.evaluate("missing.js#f", context, {})).message).toContain("no such gate file");
    await engines.behave(`cat > /dev/null\n${answers({ pass: true, message: "second" })}\n`);
    expect(await runtime.evaluate("a.js#f", context, {})).toEqual({ kind: "passed", message: "second" });
  });

  test("AC-5.3: a gate that cannot get its container is an error and nothing runs in Bubblewrap or on the host", async () => {
    const files = { "ok.js": "export const f = () => ({ pass: true });" };
    const noRuntime = await home(files, { runtime: false });
    const a = await noRuntime.runtime.evaluate("ok.js#f", context, {});
    expect(a.kind).toBe("error");
    expect(a.message).toContain("settings.containerRuntime");
    expect(await noRuntime.engines.calls()).toEqual([]);

    const noImage = await home(files, { image: false });
    const b = await noImage.runtime.evaluate("ok.js#f", context, {});
    expect(b.kind).toBe("error");
    expect(b.message).toContain("settings.image");
    expect(await noImage.engines.runs()).toEqual([]);

    const noPull = await home(files);
    await noPull.engines.flag("fail-inspect");
    await noPull.engines.flag("fail-pull");
    const c = await noPull.runtime.evaluate("ok.js#f", context, {});
    expect(c.kind).toBe("error");
    expect(c.message).toContain("could not pull image");
    expect(await noPull.engines.runs()).toEqual([]);
    expect(await noPull.engines.bwrap()).toBe("");
    for (const engines of [noRuntime.engines, noImage.engines, noPull.engines]) expect(await engines.bwrap()).toBe("");
  });

  test("a gate gets a copy of its context and cannot change the stored one", async () => {
    const { root, runtime, engines } = await home({ "mutate.js": "export const f = () => ({ pass: true });" });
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
    await engines.behave(`cat > /dev/null\n${answers({ pass: true })}\n`);

    await runtime.evaluate("mutate.js#f", built, options);

    expect(JSON.parse(await engines.stdin(1))).toMatchObject({ context: before, with: { max: 5 } });
    expect(built).toEqual(before);
    expect(options).toEqual({ max: 5 });
    expect(snapshot()).toBe(stored);
  });

  test("gate files can import the context declaration", async () => {
    const { scripts } = await home({ "typed.ts": 'import type { GateContext } from "./gate-context";\nexport function version(context: GateContext) { return { pass: true }; }' });
    await installGateDeclaration(scripts);
    expect(await readFile(path.join(scripts, "gate-context.d.ts"), "utf8")).toBe(declaration);
    expect(declaration).toContain(`version: ${GATE_CONTEXT_VERSION};`);
    expect(declaration).toContain(`GATE_CONTEXT_VERSION: ${GATE_CONTEXT_VERSION};`);
    expect(declaredKeys(declaration).length).toBeGreaterThan(10);
  });

  test("the runtime refuses a gate file that a symbolic link leads out of the scripts folder", async () => {
    const { root, scripts, runtime, engines } = await home({ "ok.js": "export const f = () => ({ pass: true });" });
    await writeFile(path.join(root, "outside.js"), "export const f = () => ({ pass: true });");
    await symlink("../outside.js", path.join(scripts, "link.js"));
    const result: GateResult = await runtime.evaluate("link.js#f", context, {});
    expect(result.kind).toBe("error");
    expect(result.message).toContain("outside the scripts folder");
    expect(await engines.runs()).toEqual([]);
  });
});
