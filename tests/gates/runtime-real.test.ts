// Real-Podman check of a function gate: it runs in a container that has its scripts folder read-only, no network, no
// environment and no sight of the host, and a gate that runs past its limit leaves no container behind. Skipped, with the
// reason, unless a rootless Podman and the test image are usable here; in the Real Podman job a skipped file fails the job.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import net from "node:net";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { GateRuntime } from "../../src/gates/runtime";
import { TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(120_000);
const reason = unusableReason("podman");
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const GATES = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
export function passes(context, { n }) { return { pass: context.todos.length === n, message: "saw " + context.todos.length }; }
export function environment() { return { pass: true, message: JSON.stringify({ keys: Object.keys(process.env).sort(), container: existsSync("/run/.containerenv") }) }; }
export async function network(_context, { port }) {
  const reached = await fetch("http://127.0.0.1:" + port).then(() => true, () => false);
  return { pass: true, message: "reached=" + reached };
}
export function writesScripts() { writeFileSync(import.meta.dir + "/new.txt", "x"); return { pass: true, message: "wrote" }; }
export function readsHost(_context, { file }) { return { pass: true, message: readFileSync(file, "utf8") }; }
export function hangs() { while (true) {} }
`;

(reason ? describe.skip : describe)("function gates in a real podman container", () => {
  async function gates() {
    const base = await shortTemporaryDirectory("cv-gates-real-", { visibleInSandbox: true });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const scripts = path.join(base, "scripts");
    await mkdir(scripts);
    await writeFile(path.join(scripts, "gates.js"), GATES);
    const secret = path.join(base, "host-secret.txt");
    await writeFile(secret, "HOST-SECRET");
    const runtime = new GateRuntime({ roots: [scripts], timeoutMs: 20_000, graceMs: 30_000, runtime: { engine: "podman" }, image: { reference: TEST_IMAGE, pull: "missing" } });
    return { base, scripts, secret, runtime, hung: new GateRuntime({ roots: [scripts], timeoutMs: 1_500, graceMs: 30_000, runtime: { engine: "podman" }, image: { reference: TEST_IMAGE, pull: "missing" } }) };
  }
  const context = { todos: [{ id: "t" }] };
  const leftOver = () => Bun.spawnSync(["podman", "ps", "--all", "--filter", "name=conveyor-gate-", "--format", "{{.Names}}"]).stdout.toString().trim();

  test("AC-8.1: a gate runs in a container and its answer comes back", async () => {
    const { runtime } = await gates();
    expect(await runtime.evaluate("gates.js#passes", context, { n: 1 })).toEqual({ kind: "passed", message: "saw 1" });
    expect(await runtime.evaluate("gates.js#passes", context, { n: 2 })).toEqual({ kind: "failed", message: "saw 1" });
    expect(leftOver()).toBe("");
  });

  test("AC-8.1: a gate has no network, no environment, a read-only scripts folder and no view of the host", async () => {
    const { runtime, scripts, secret } = await gates();
    const server = net.createServer((socket) => { connections += 1; socket.destroy(); });
    let connections = 0;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as net.AddressInfo).port;

    // A variable of the service's own environment must not reach the gate; the engine adds a few of its own.
    process.env.CONVEYOR_GATE_CANARY = "canary";
    cleanups.push(() => { delete process.env.CONVEYOR_GATE_CANARY; });
    const env = await runtime.evaluate("gates.js#environment", context, {});
    expect(env.kind).toBe("passed");
    const seen = JSON.parse(env.message) as { keys: string[]; container: boolean };
    expect(seen.container).toBe(true);
    expect(seen.keys).not.toContain("CONVEYOR_GATE_CANARY");
    const engineOwn = new Set(["HOME", "HOSTNAME", "PATH", "TERM", "container"]);
    expect(seen.keys.filter((key) => !engineOwn.has(key))).toEqual([]);
    expect(env.message).not.toMatch(/TOKEN|SECRET|PASSWORD/);
    expect(await runtime.evaluate("gates.js#network", context, { port })).toEqual({ kind: "passed", message: "reached=false" });
    expect(connections).toBe(0);
    const write = await runtime.evaluate("gates.js#writesScripts", context, {});
    expect(write.kind).toBe("error");
    expect(await readdir(scripts)).toEqual(["gates.js"]);
    const read = await runtime.evaluate("gates.js#readsHost", context, { file: secret });
    expect(read.kind).toBe("error");
    expect(read.message).not.toContain("HOST-SECRET");
  });

  test("AC-8.1: a gate that runs past its limit is an error and no container is left", async () => {
    const { hung } = await gates();
    const result = await hung.evaluate("gates.js#hangs", context, {});
    expect(result.kind).toBe("error");
    expect(result.message).toContain("timed out");
    expect(leftOver()).toBe("");
  });
});
