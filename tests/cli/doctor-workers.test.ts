import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { CommandBus } from "../../src/commands/bus";
import type { ControlSources } from "../../src/app/control-sources";
import { EXIT } from "../../src/cli/args";
import { runCli } from "../../src/cli/main";
import { createControlHandler, serveControlSocket, type ControlInfo } from "../../src/control/server";
import { joinCoordinator } from "../../src/worker/client";
import { machineIdentity, machineSource } from "../../src/worker/machine";
import { WORKER_FACTS, workerWorld } from "../support/worker-world";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const cleanups: (() => unknown)[] = [];
const original = { ...machineSource };
afterEach(async () => {
  Object.assign(machineSource, original);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const THIS_MACHINE = "machine-id-of-this-test-machine";
const OTHER_MACHINE = "machine-id-of-another-machine";

async function run(home: string, ...argv: string[]) {
  const out: string[] = [];
  const code = await runCli([...argv, "--home", home], { out: (text) => out.push(text), err: (text) => out.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n") };
}

/** An initialised home whose configuration has (or has not) a workers endpoint, and a coordinator behind its control socket (or none). */
async function world(options: { endpoint?: boolean; service?: boolean } = {}) {
  machineSource.read = async () => THIS_MACHINE;
  const home = await shortTemporaryDirectory("conveyor-doctor-workers-", { socketPath: "run/control.sock" });
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, "password"), "a-long-enough-test-password\n");
  expect((await run(home, "init", "--admin-username", "admin", "--admin-password-file", path.join(home, "password"))).code).toBe(EXIT.ok);
  const config = path.join(home, "config/conveyor.yaml");
  if (options.endpoint !== false) await appendFile(config, "\nworkers:\n  listen: 127.0.0.1:7789\n  url: wss://workers.example.com/worker\n");
  const w = await workerWorld(cleanups);
  if (options.service !== false) {
    const sources: Pick<ControlSources, "store" | "commands"> = { store: w.store, commands: new CommandBus(w.store.events()) };
    const handler = createControlHandler(sources as ControlSources, { home, supervised: false } as ControlInfo, { workers: w.coordinator });
    await mkdir(path.join(home, "run"), { recursive: true });
    const server = await serveControlSocket(path.join(home, "run/control.sock"), async (request) => (new URL(request.url).pathname === "/v1/status" ? Response.json({}) : handler(request)));
    cleanups.push(() => server.stop());
  }
  /** A worker that joined under `name` and says it is on the machine with `id` (none: it says nothing, as an older release). */
  const join = async (name: string, id: string | null) => {
    const identity = await joinCoordinator(w.url, w.enroll(name));
    machineSource.read = async () => id;
    const machine = id ? await machineIdentity() : null;
    machineSource.read = async () => THIS_MACHINE;
    const worker = w.start(identity, { facts: { ...WORKER_FACTS, ...(machine ? { machine } : {}) } });
    await worker.connected();
    return { identity, worker };
  };
  const own = async () => {
    const result = await run(home, "doctor", "--json");
    const checks = (JSON.parse(result.out) as { checks: { name: string; status: string; detail: string; fix?: string }[] }).checks;
    return { code: result.code, checks: checks.filter(({ name }) => name === "own worker") };
  };
  return { ...w, home, join, own };
}

const failing = { status: "fail", fix: expect.stringContaining("docs/workers.md") };

describe("conveyor doctor on a coordinator with a workers endpoint", () => {
  test("fails with a pointer to the setup when no worker is connected", async () => {
    const w = await world();
    const { code, checks } = await w.own();
    expect(checks).toEqual([expect.objectContaining({ ...failing, detail: expect.stringContaining("no worker runs on this machine") })]);
    expect(code).toBe(EXIT.failure);
  });

  test("does not count a worker of this machine that is lost or revoked", async () => {
    const w = await world();
    const { identity, worker } = await w.join("pi", THIS_MACHINE);
    worker.stop.abort();
    await worker.ended.catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while (w.presence(identity.workerId) === "connected" && Date.now() < deadline) await Bun.sleep(10);
    expect((await w.own()).checks).toEqual([expect.objectContaining(failing)]);
    w.store.workers().revoke(identity.workerId);
    expect((await w.own()).checks).toEqual([expect.objectContaining(failing)]);
  });

  test("shows no such check without a workers endpoint", async () => {
    const w = await world({ endpoint: false });
    expect((await w.own()).checks).toEqual([]);
  });

  test("completes and does not say ok when the service does not run", async () => {
    const w = await world({ service: false });
    const { code, checks } = await w.own();
    expect(checks).toEqual([expect.objectContaining(failing)]);
    expect(code).toBe(EXIT.failure);
  });

  test("AC-51.2 without a running service doctor still runs its other checks and has no environment section", async () => {
    const w = await world({ service: false });
    const result = await run(w.home, "doctor", "--json");
    const checks = (JSON.parse(result.out) as { checks: { name: string; status: string }[] }).checks;
    expect(checks.length).toBeGreaterThan(1);
    expect(checks.some(({ name }) => name === "Auto-upgrade")).toBe(true);
    expect(checks.filter(({ name }) => name.startsWith("Environment "))).toEqual([]);
    // Nothing fails for the missing section.
    expect(checks.filter(({ status, name }) => status === "fail" && /nvironment/.test(name))).toEqual([]);
  });

  test("is ok with a connected worker of this machine, also while it is drained", async () => {
    const w = await world();
    await w.join("pi", THIS_MACHINE);
    expect((await w.own()).checks).toEqual([expect.objectContaining({ status: "ok", detail: expect.stringContaining("pi") })]);
    expect((await run(w.home, "worker", "drain", "pi")).code).toBe(EXIT.ok);
    expect((await w.own()).checks).toEqual([expect.objectContaining({ status: "ok" })]);
  });

  test("stays failing with workers of other machines only, and with one of an older release", async () => {
    const w = await world();
    await w.join("pi", OTHER_MACHINE);
    await w.join("arm", null);
    const { checks } = await w.own();
    expect(checks).toEqual([expect.objectContaining(failing)]);
    expect(checks[0]!.detail).toMatch(/^no worker runs on this machine \(2 connected from other machines\)/);
  });

  test("stays failing when the worker of this machine is lost and another machine's is connected", async () => {
    const w = await world();
    const own = await w.join("pi", THIS_MACHINE);
    own.worker.stop.abort();
    await own.worker.ended.catch(() => undefined);
    const deadline = Date.now() + 5_000;
    while (w.presence(own.identity.workerId) === "connected" && Date.now() < deadline) await Bun.sleep(10);
    await w.join("arm", OTHER_MACHINE);
    expect((await w.own()).checks).toEqual([expect.objectContaining(failing)]);
  });
});
