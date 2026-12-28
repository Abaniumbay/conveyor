import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ControlSources } from "../../src/app/control-sources";
import { EXIT } from "../../src/cli/args";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";
import { CommandBus } from "../../src/commands/bus";
import { createControlHandler, serveControlSocket, type ControlInfo } from "../../src/control/server";
import { ConveyorStore } from "../../src/db/store";
import { log, type LogRecord } from "../../src/log/logger";
import { currentVersion, stageRelease } from "../../src/release/install";
import { BUILD } from "../../src/version";
import { joinCoordinator, WorkerClient } from "../../src/worker/client";
import { WorkerCoordinator } from "../../src/worker/coordinator";
import { fakePodman } from "../support/fake-podman";
import { fakeRelease } from "../support/fake-release";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { dashboardViews } from "../support/dashboard";
import { cleanFixtures, fixture } from "../support/machines-fixture";
import { WORKER_FACTS, workerWorld } from "../support/worker-world";
import { ConveyorService } from "../../src/app/service";
import { until as waitUntil, afterReactions } from "../support/wait";

cleanFixtures();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function cli(home: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...argv, "--home", home], { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A port nothing listens on: the worker's proof names the address, so it is chosen before the coordinator starts. */
function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);
  return port;
}

async function world(options: { endpoint?: boolean; version?: string; machines?: string[]; publicUrl?: string } = {}) {
  const root = await shortTemporaryDirectory("conveyor-worker-", { socketPath: "main/run/control.sock" });
  const [home, machine] = [path.join(root, "main"), path.join(root, "pi")];
  await mkdir(path.join(home, "state"), { recursive: true });
  const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
  const port = freePort();
  const listener = `ws://127.0.0.1:${port}/worker`;
  const url = options.publicUrl ?? listener;
  const workers = options.endpoint === false ? undefined : new WorkerCoordinator({ workers: store.workers(), url, heartbeatMs: 2_000, leaseMs: 60_000, machines: {}, repositories: () => ["repo"], visibility: () => "private", version: options.version ?? BUILD.version });
  workers?.listen({ hostname: "127.0.0.1", port });
  const commands = new CommandBus(store.events());
  // The worker routes read only the store and the command bus.
  const control = await serveControlSocket(path.join(home, "run/control.sock"), createControlHandler({ store, commands, ...(options.machines ? { config: { workers: { machines: Object.fromEntries(options.machines.map((name) => [name, { repositories: [], publicRepositories: false, labels: [] }])) } } } : {}) } as unknown as ControlSources, { home, supervised: false } as ControlInfo, { workers }));
  cleanups.push(async () => {
    await control.stop();
    await workers?.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const tokenFile = path.join(root, "token");
  const enroll = async (name: string) => {
    const { code, out } = await cli(home, "worker", "enroll", name, "--json");
    expect(code).toBe(EXIT.ok);
    const enrollment = JSON.parse(out) as { url: string; token: string };
    await writeFile(tokenFile, `${enrollment.token}\n`);
    return enrollment;
  };
  return { home, machine, store, workers, url, listener, tokenFile, enroll };
}

describe("conveyor worker", () => {
  test("a machine joins, connects, is listed and is revoked", async () => {
    const w = await world();
    expect((await w.enroll("pi")).url).toBe(w.url);
    expect((await cli(w.home, "worker", "list")).out).toBe("No worker has joined.");
    expect(await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.ok, out: "Joined. Start the worker with: conveyor worker" });
    const identity = path.join(w.machine, "worker.json");
    expect((await stat(identity)).mode & 0o777).toBe(0o600);
    expect((await cli(w.home, "worker", "list")).out).toContain("never connected");

    const running = cli(w.machine, "worker", "--slots", "3");
    while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    expect((await cli(w.home, "worker", "list")).out).toMatch(/^pi {2}connected since .* 0\/3 jobs, (arm64|x64), Conveyor /);
    const listed = (await cli(w.home, "worker", "list", "--json")).out;
    expect(JSON.parse(listed)).toEqual([expect.objectContaining({ name: "pi", presence: "connected", jobs: [] })]);
    expect(listed).not.toContain((JSON.parse(await readFile(identity, "utf8")) as { publicKey: string }).publicKey);

    expect(await cli(w.home, "worker", "revoke", "pi")).toMatchObject({ code: EXIT.ok, out: "Revoked worker pi." });
    expect(await running).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("revoked") });
    expect((await cli(w.home, "worker", "list")).out).toBe("No worker has joined.");
    expect(w.store.events().read({ limit: 100 }).map((event) => event.type).filter((type) => type.startsWith("worker."))).toEqual([
      "worker.enrollmentCreated", "worker.joined", "worker.presenceChanged", "worker.revoked", "worker.presenceChanged",
    ]);
    // Enrolling and revoking are commands, and the token is in no event.
    expect(w.store.events().read({ limit: 100 }).filter((event) => event.type === "command.accepted")).toHaveLength(2);
    expect(JSON.stringify(w.store.events().read({ limit: 100 }))).not.toContain("cvwk_");
  });

  test("a worker reports the memory and CPUs it can hold a container to, and the list names the steps it runs", async () => {
    const w = await world();
    const before = process.env.PATH;
    cleanups.push(() => { process.env.PATH = before; });
    const podman = await fakePodman(path.join(w.home, "podman"));
    const info = (controllers: string[]) => writeFile(path.join(w.home, "podman/info.json"), JSON.stringify({ host: { cgroupControllers: controllers, memTotal: 4096, cpus: 4 } }));
    const facts = async () => {
      const running = cli(w.machine, "worker");
      while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
      return { running, facts: w.store.workers().list()[0]!.facts! };
    };
    await info(["cpu", "pids"]);
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const { running, facts: reported } = await facts();
    // Its kernel has no memory controller, so it promises no memory.
    expect(reported).toMatchObject({ cpus: 4 });
    expect(reported.memory).toBeUndefined();
    const { id } = w.store.workers().list()[0]!;
    w.store.workers().grantLease(id, "job", { repositoryId: "app", itemId: "app:7", stageId: "verify", stepId: "check" });
    expect((await cli(w.home, "worker", "list")).out).toMatch(/1\/1 jobs.*\n {2}app:7 verify\.check since /);
    expect((await podman.calls()).filter(([command]) => command === "info")).toHaveLength(1);
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  describe("the load of a worker", () => {
    const SAMPLE = { cpuLoad: 0.5, memoryUsedBytes: 4e9, memoryTotalBytes: 8e9, diskFreeBytes: 50e9, diskTotalBytes: 100e9 };
    type Listed = { name: string; load: unknown; [key: string]: unknown };

    /** A worker that joined by the CLI's own enrollment and is connected by a client with this sampler. */
    async function connect(w: Awaited<ReturnType<typeof world>>, name: string, loadSampler: (() => typeof SAMPLE | null) | null) {
      const identity = await joinCoordinator(w.url, (await w.enroll(name)).token);
      if (!loadSampler) return identity;
      const stop = new AbortController();
      const client = new WorkerClient({ identity, facts: WORKER_FACTS, retryMs: [5], loadSampler });
      const ended = client.run(stop.signal);
      cleanups.push(async () => { stop.abort(); await ended.catch(() => undefined); });
      while (w.store.workers().get(identity.workerId)!.presence !== "connected") await Bun.sleep(5);
      return identity;
    }
    const listed = async (home: string) => JSON.parse((await cli(home, "worker", "list", "--json")).out) as Listed[];

    test("AC-8.1, AC-8.3: the list shows each worker's latest load and when it was reported, and its text keeps working", async () => {
      const w = await world();
      const pi = await connect(w, "pi", () => SAMPLE);
      await connect(w, "arm", null);
      while (w.store.workers().get(pi.workerId)!.load === null) await Bun.sleep(5);
      const before = (await listed(w.home)).find((worker) => worker.name === "pi")!;
      expect(before.load).toEqual({ at: expect.any(String), ...SAMPLE });
      expect(new Date((before.load as { at: string }).at).toISOString()).toBe((before.load as { at: string }).at);
      expect((await listed(w.home)).find((worker) => worker.name === "arm")!.load).toBeNull();
      expect(Object.keys(before).sort()).toEqual(["drainedAt", "facts", "id", "jobs", "joinedAt", "load", "name", "presence", "presenceAt", "problems"].sort());

      const later = new Date(Date.parse((before.load as { at: string }).at) + 120_000).toISOString();
      expect(w.store.workers().recordLoad(pi.workerId, { ...SAMPLE, cpuLoad: 0.9 }, later)).toBe(true);
      expect((await listed(w.home)).find((worker) => worker.name === "pi")!.load).toEqual({ at: later, ...SAMPLE, cpuLoad: 0.9 });

      const text = await cli(w.home, "worker", "list");
      expect(text.code).toBe(EXIT.ok);
      expect(text.out).toMatch(/^arm .*never connected/m);
      expect(text.out).toMatch(/^pi {2}connected since /m);
      expect(text.out).not.toMatch(/undefined|NaN/);
    });

    test("AC-3.2: a worker that reports nothing is listed with load null, never zeros", async () => {
      const w = await world();
      let asked = 0;
      await connect(w, "pi", () => { asked += 1; return null; });
      await waitUntil(() => asked > 0);
      await afterReactions();
      const [worker] = await listed(w.home);
      expect(worker).toHaveProperty("load", null);
      expect(JSON.stringify(worker)).not.toMatch(/cpuLoad|memoryUsedBytes|diskFreeBytes/);
    });
  });

  describe("the problems of a worker", () => {
    const GIB = 1024 ** 3;
    const sample = (free: number, used: number) => ({ cpuLoad: 0.1, memoryUsedBytes: Math.round(used * 16 * GIB), memoryTotalBytes: 16 * GIB, diskFreeBytes: Math.round(free * 100 * GIB), diskTotalBytes: 100 * GIB });
    const FACTS = { ...WORKER_FACTS, version: BUILD.version };
    type Problem = { kind: string; text: string };
    /** A worker that joined by the CLI's own enrollment and reported to the store, `age` minutes ago. */
    async function join(w: Awaited<ReturnType<typeof world>>, name: string, load: ReturnType<typeof sample>, age = 5) {
      const identity = await joinCoordinator(w.url, (await w.enroll(name)).token);
      w.store.workers().setPresence(identity.workerId, "connected", FACTS);
      w.store.workers().recordLoad(identity.workerId, load, new Date(Date.now() - age * 60_000).toISOString());
      return identity.workerId;
    }
    const problems = async (home: string) => Object.fromEntries((JSON.parse((await cli(home, "worker", "list", "--json")).out) as { name: string; problems: Problem[] }[]).map(({ name, problems }) => [name, problems]));

    test("AC-7.1, AC-8.1: the list prints each problem under its worker, and --json carries them with the other fields", async () => {
      const w = await world();
      await join(w, "pi", sample(0.05, 0.95));
      await join(w, "alpha", sample(0.5, 0.4));
      const text = (await cli(w.home, "worker", "list")).out.split("\n");
      const at = text.findIndex((line) => line.startsWith("pi  connected since "));
      expect(text[at + 1]).toContain("free space on that machine");
      expect(text[at + 2]).toContain("lower its slots or add memory");
      expect(text.filter((line) => line.includes("Problem"))).toHaveLength(2);
      expect(text[text.findIndex((line) => line.startsWith("alpha  connected since ")) + 1]).toStartWith("pi  connected since ");
      const listed = await problems(w.home);
      expect(listed.pi!.map(({ kind }) => kind)).toEqual(["little-disk", "little-memory"]);
      expect(listed.pi![0]!.text).toContain("free space on that machine");
      expect(listed.alpha).toEqual([]);
      const [first] = JSON.parse((await cli(w.home, "worker", "list", "--json")).out) as Record<string, unknown>[];
      for (const field of ["id", "name", "presence", "presenceAt", "drainedAt", "facts", "jobs"]) expect(first).toHaveProperty(field);
    });

    test("AC-7.2: a newer report with enough disk clears the problem", async () => {
      const w = await world();
      const id = await join(w, "pi", sample(0.05, 0.4), 10);
      expect((await cli(w.home, "worker", "list")).out).toContain("free space on that machine");
      w.store.workers().recordLoad(id, sample(0.6, 0.4), new Date().toISOString());
      expect((await cli(w.home, "worker", "list")).out).not.toContain("free space on that machine");
    });

    test("AC-7.3: a configured worker that was lost is marked, one that is not configured is not", async () => {
      const w = await world({ machines: ["pi"] });
      for (const name of ["pi", "beta"]) {
        const id = await join(w, name, sample(0.5, 0.4));
        w.store.workers().setPresence(id, "lost");
        w.store.sqlite().query("UPDATE workers SET presence_at = ? WHERE id = ?").run(new Date(Date.now() - 6 * 60_000).toISOString(), id);
      }
      const text = (await cli(w.home, "worker", "list")).out.split("\n");
      const at = (name: string) => text.findIndex((line) => line.startsWith(`${name}  lost since `));
      expect(text[at("pi") + 1]).toContain("start it, or remove it from the configuration");
      expect(text.filter((line) => line.includes("remove it from the configuration"))).toHaveLength(1);
      expect((await problems(w.home)).beta).toEqual([]);
    });

    test("AC-8.2: the JSON names the problems the dashboard does, and clears them as the losses age out", async () => {
      const w = await world();
      const id = await join(w, "pi", sample(0.5, 0.4));
      for (let i = 0; i < 3; i++) { w.store.workers().setPresence(id, "lost"); w.store.workers().setPresence(id, "connected", FACTS); }
      expect((await problems(w.home)).pi!.map(({ kind }) => kind)).toEqual(["unstable-connection"]);
      expect((await problems(w.home)).pi![0]!.text).toContain("check that machine's network and service");
      const { config, store: spare } = await fixture();
      cleanups.push(() => spare.close());
      const dashboard = () => dashboardViews(new ConveyorService(config, w.store, {} as never)).dashboard("csrf").workers!.find((worker) => worker.name === "pi")!.problems;
      expect(dashboard()).toEqual((await problems(w.home)).pi as never);
      w.store.sqlite().exec("UPDATE events SET occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at, '-2 hours') WHERE type = 'worker.presenceChanged'");
      expect((await problems(w.home)).pi).toEqual([]);
      expect(dashboard()).toEqual([]);
    });
  });

  /** A worker with only the programs named here (and the fake engine) on its PATH: the harnesses it reports are the ones it finds. */
  async function reportedHarnesses(programs: Record<string, string>) {
    const w = await world();
    const before = process.env.PATH;
    cleanups.push(() => { process.env.PATH = before; });
    const podman = await fakePodman(path.join(w.home, "podman"));
    await writeFile(path.join(w.home, "podman/info.json"), JSON.stringify({ host: { cgroupControllers: ["cpu", "pids", "memory"], memTotal: 8 * 1024 ** 3, cpus: 4 } }));
    const bin = path.join(w.home, "tools");
    await mkdir(bin, { recursive: true });
    for (const [name, body] of Object.entries(programs)) {
      await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    process.env.PATH = `${path.join(w.home, "podman/bin")}:${bin}`;
    void podman;
    await w.enroll("desk");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const running = cli(w.machine, "worker");
    while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    const facts = w.store.workers().list()[0]!.facts!;
    const listed = (await cli(w.home, "worker", "list")).out;
    await cli(w.home, "worker", "revoke", "desk");
    await running;
    return { facts, listed };
  }

  test("a worker whose pi reports its version advertises exactly that version", async () => {
    for (const [banner, version] of [["1.5.2", "1.5.2"], ["pi version 1.6.0-beta.1", "1.6.0-beta.1"]] as const) {
      const { facts, listed } = await reportedHarnesses({ pi: `echo '${banner}'` });
      expect(facts.harnesses.pi).toBe(version);
      expect(listed).toContain(`pi ${version}`);
    }
  });

  test("a worker without pi, or whose pi does not answer, omits it and keeps its other harnesses", async () => {
    for (const programs of [{ claude: "echo 2.1.0" }, { claude: "echo 2.1.0", pi: "exit 1" }]) {
      const { facts } = await reportedHarnesses(programs);
      expect(facts.harnesses).toEqual({ "claude-code": "2.1.0" });
      expect(Object.hasOwn(facts.harnesses, "pi")).toBe(false);
    }
  });

  test("a drained worker takes no job until it is resumed, also once its jobs ended", async () => {
    const w = await world();
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const running = cli(w.machine, "worker");
    while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    const { id } = w.store.workers().list()[0]!;
    const lease = w.workers!.grant(id, "job-1")!;
    expect(await cli(w.home, "worker", "drain", "pi")).toMatchObject({ code: EXIT.ok, out: "Worker pi takes no new jobs. It still runs 1; conveyor worker list shows when they ended." });
    expect((await cli(w.home, "worker", "list")).out).toContain(", drained since ");
    w.store.workers().endLease(id, lease.id, "released");
    expect(w.workers!.accepts(id)).toBe(false);
    expect(w.workers!.grant(id, "job-2")).toBeNull();
    expect(JSON.parse((await cli(w.home, "worker", "drain", "pi", "--json")).out)).toEqual({ name: "pi", drained: true, jobs: 0 });
    expect(await cli(w.home, "worker", "resume", "pi")).toMatchObject({ code: EXIT.ok, out: "Worker pi takes jobs again." });
    expect(w.workers!.accepts(id)).toBe(true);
    expect(await cli(w.home, "worker", "drain", "other")).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("no worker is named other") });
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  test("a worker that runs as a service ends once the coordinator's release is in place, and its log reaches the coordinator", async () => {
    const w = await world({ version: "99.0.0" });
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const prefix = path.join(w.home, "prefix");
    await stageRelease(await fakeRelease(w.home, "99.0.0"), prefix);
    const before = { ...systemd };
    const invocation = process.env.INVOCATION_ID;
    cleanups.push(() => { Object.assign(systemd, before); if (invocation === undefined) delete process.env.INVOCATION_ID; else process.env.INVOCATION_ID = invocation; });
    systemd.prefix = async () => prefix;
    process.env.INVOCATION_ID = "test";
    const records: LogRecord[] = [];
    cleanups.push(log.attach({ write: (record) => records.push(record) }));
    // It warns about this while it starts, before it is connected.
    await mkdir(path.join(w.machine, "worker"), { recursive: true });
    await writeFile(path.join(w.machine, "worker/storage.json"), "{");
    expect((await cli(w.machine, "worker")).code).toBe(EXIT.ok);
    expect(await currentVersion(prefix)).toBe("99.0.0");
    expect(records).toContainEqual(expect.objectContaining({ level: "warn", message: "On a worker: The record of used images and caches could not be read", worker: "pi" }));
  });

  test("a worker started by hand does not change its release; it says how to", async () => {
    const w = await world({ version: "99.0.0" });
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const records: LogRecord[] = [];
    cleanups.push(log.attach({ write: (record) => records.push(record) }));
    const invocation = process.env.INVOCATION_ID;
    cleanups.push(() => { if (invocation !== undefined) process.env.INVOCATION_ID = invocation; });
    delete process.env.INVOCATION_ID;
    const running = cli(w.machine, "worker");
    while (!records.some(({ message }) => message.includes("upgrade it with conveyor upgrade"))) await Bun.sleep(5);
    expect(w.store.workers().list()[0]!.presence).toBe("connected");
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  test("a used token and a machine that already joined are refused", async () => {
    const w = await world();
    await w.enroll("pi");
    expect((await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile)).code).toBe(EXIT.ok);
    expect(await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("already joined") });
    expect(await cli(`${w.machine}-2`, "worker", "join", w.url, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("already used") });
  });

  test("a name in use, an invalid name, an unknown name and an unencrypted address are refused with the reason", async () => {
    const w = await world();
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    expect(await cli(w.home, "worker", "enroll", "pi")).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("already named pi") });
    expect(await cli(w.home, "worker", "enroll", "My Pi")).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("lowercase") });
    expect(await cli(w.home, "worker", "revoke", "other")).toMatchObject({ code: EXIT.failure, err: "no worker is named other" });
    expect(await cli(`${w.machine}-2`, "worker", "join", "ws://workers.example.com/worker", "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("wss://") });
  });

  test("without a worker endpoint the commands say what to configure", async () => {
    const w = await world({ endpoint: false });
    for (const argv of [["list"], ["enroll", "pi"], ["revoke", "pi"]]) {
      expect(await cli(w.home, "worker", ...argv)).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("set workers.url") });
    }
  });

  test("a machine that has not joined cannot run as a worker", async () => {
    const w = await world();
    expect(await cli(w.machine, "worker")).toMatchObject({ code: EXIT.config, err: expect.stringContaining("conveyor worker join") });
  });

  test("a home whose path is too long for a job's sockets is refused before the worker connects", async () => {
    const w = await world();
    const home = path.join(w.machine, "h".repeat(80));
    const { url } = await w.enroll("pi");
    expect((await cli(home, "worker", "join", url, "--token-file", w.tokenFile)).code).toBe(EXIT.ok);
    expect(await cli(home, "worker")).toMatchObject({ code: EXIT.config, err: expect.stringContaining("shorter path") });
    expect(w.store.workers().list()).toEqual([expect.objectContaining({ name: "pi", facts: null })]);
  });
});

describe("conveyor worker show", () => {
  const ITEM = "github:owner/app#7";
  /** A joined 'pi' and a store with an item the steps belong to. */
  async function joined(options: { connect?: boolean } = {}) {
    const w = await world();
    w.store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/app", folder: w.home, configHash: "h" });
    w.store.upsertIssue({ id: ITEM, repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.com/7", title: "T", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z" });
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    let running: Promise<unknown> | null = null;
    if (options.connect !== false) {
      running = cli(w.machine, "worker", "--slots", "3");
      while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    }
    const pi = w.store.workers().list()[0]!;
    const step = (startedAt: string, outcome: "done" | "failed", stepId = "check") => {
      const id = w.store.stepExecutions().start({ itemId: ITEM, stageId: "verify", stepId, kind: "script", machine: { kind: "worker", workerId: pi.id, name: "pi" } });
      w.store.sqlite().query("UPDATE step_executions SET started_at = ? WHERE id = ?").run(startedAt, id);
      w.store.stepExecutions().finish(id, outcome);
      return id;
    };
    const stop = async () => { await cli(w.home, "worker", "revoke", "pi"); await running; };
    return { ...w, pi, step, stop };
  }
  type Page = { worker: Record<string, unknown>; steps: { id: string }[]; nextBefore: string | null; timeline: { kind: string; from?: string; to?: string }[] };

  test("AC-4.1, AC-5.1: prints the state, slots, steps and timeline newest first; --json is the control endpoint's body", async () => {
    const w = await joined();
    w.step("2026-12-20T10:00:00Z", "done", "older-step");
    w.step("2026-12-20T11:00:00Z", "failed", "newer-step");
    w.store.workers().grantLease(w.pi.id, "job-1", { repositoryId: "repo", itemId: ITEM, stageId: "verify", stepId: "check" });
    await cli(w.home, "worker", "drain", "pi");
    const shown = await cli(w.home, "worker", "show", "pi");
    expect(shown.code).toBe(EXIT.ok);
    const at = (text: string) => shown.out.indexOf(text);
    expect(shown.out).toMatch(/^pi {2}connected since .*, drained since .* {2}1\/3 jobs/);
    expect(at("newer-step")).toBeGreaterThan(0);
    expect(at("older-step")).toBeGreaterThan(at("newer-step"));
    expect(shown.out).toMatch(/newer-step {2}failed/);
    const timeline = shown.out.slice(at("Timeline"));
    expect(timeline.indexOf("drained")).toBeGreaterThan(0);
    expect(timeline.indexOf("connected")).toBeGreaterThan(timeline.indexOf("drained"));
    expect(shown.out).not.toContain(w.store.workers().list()[0]!.publicKey);

    const json = await cli(w.home, "worker", "show", "pi", "--json");
    expect(json.code).toBe(EXIT.ok);
    const page = JSON.parse(json.out) as Page;
    const direct = await (await fetch("http://conveyor/v1/workers/pi", { unix: path.join(w.home, "run/control.sock") })).json();
    expect(page).toEqual(direct as Page);
    expect(page.steps).toHaveLength(2);
    expect(page.timeline.map(({ kind }) => kind)).toEqual(["drained", "connected"]);
    expect(json.out).not.toContain("publicKey");
    await w.stop();
  });

  test("AC-4.2, AC-5.2: steps come in pages of twenty and the cursor reaches the rest", async () => {
    const w = await joined();
    for (let index = 0; index < 25; index += 1) w.step(`2026-12-20T10:${String(index).padStart(2, "0")}:00Z`, "done");
    const first = await cli(w.home, "worker", "show", "pi");
    expect(first.out.match(/ {2}verify\.check /g)).toHaveLength(20);
    const cursor = /--before (\S+)/.exec(first.out)![1]!;
    const second = await cli(w.home, "worker", "show", "pi", "--before", cursor);
    expect(second.out.match(/ {2}verify\.check /g)).toHaveLength(5);
    expect(second.out).not.toContain("--before");

    const one = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as Page;
    expect(one.steps).toHaveLength(20);
    expect(one.nextBefore).not.toBeNull();
    const two = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json", "--before", one.nextBefore!)).out) as Page;
    expect(two.steps).toHaveLength(5);
    expect(two.nextBefore).toBeNull();
    expect(new Set([...one.steps, ...two.steps].map(({ id }) => id)).size).toBe(25);
    await w.stop();
  });

  test("AC-4.3: a worker that never connected prints cleanly", async () => {
    const w = await joined({ connect: false });
    const shown = await cli(w.home, "worker", "show", "pi");
    expect(shown.code).toBe(EXIT.ok);
    expect(shown.out).toContain("never connected");
    expect(shown.out).toContain("No steps.");
    expect(shown.out).toContain("Nothing is recorded yet.");
    expect(shown.out).not.toMatch(/undefined|null/);
  });

  test("AC-2.3, AC-3.4: drain and resume through the CLI and a new release reported by a real handshake reach the timeline", async () => {
    const w = await world();
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const { id } = w.store.workers().list()[0]!;
    w.store.workers().setPresence(id, "lost", { ...WORKER_FACTS, version: "0.1.0" });
    const running = cli(w.machine, "worker");
    while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    await cli(w.home, "worker", "drain", "pi");
    await cli(w.home, "worker", "resume", "pi");
    const page = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as Page;
    expect(page.timeline.map(({ kind }) => kind)).toEqual(["resumed", "drained", "connected", "releaseChanged"]);
    expect(page.timeline[3]).toMatchObject({ from: "0.1.0", to: BUILD.version });
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  test("AC-6.1, AC-6.2, AC-6.3, AC-6.4: unknown, revoked and malformed names fail naming it; a missing name is usage; no endpoint keeps its message", async () => {
    const w = await joined();
    for (const argv of [["show", "ghost"], ["show", "ghost", "--json"]]) {
      expect(await cli(w.home, "worker", ...argv)).toMatchObject({ code: EXIT.failure, out: "", err: expect.stringContaining("no worker is named ghost") });
    }
    await w.stop();
    expect(await cli(w.home, "worker", "show", "pi")).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("no worker is named pi") });
    expect(await cli(w.home, "worker", "show", "Bad_Name")).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("no worker is named Bad_Name") });
    expect(await cli(w.home, "worker", "show", "a/b")).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("no worker is named a/b") });
    expect(await cli(w.home, "worker", "show")).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("missing name") });
    const none = await world({ endpoint: false });
    expect(await cli(none.home, "worker", "show", "pi")).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("no worker endpoint is configured") });
  });

  test("AC-1.2 a machine joins through the loopback listener while workers.url is another public address", async () => {
    const w = await world({ publicUrl: "wss://workers.example.com/worker" });
    expect((await w.enroll("pi")).url).toBe("wss://workers.example.com/worker");
    expect(await cli(w.machine, "worker", "join", w.listener, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.ok, out: "Joined. Start the worker with: conveyor worker" });
    expect(JSON.parse(await readFile(path.join(w.machine, "worker.json"), "utf8"))).toMatchObject({ coordinator: w.listener });
    expect((await cli(w.home, "worker", "list")).out).toContain("pi");
  });

  test("AC-3.2 a machine joins through the public wss address of a coordinator that also takes direct connections", async () => {
    const cleanups: (() => unknown)[] = [];
    const tls = await workerWorld(cleanups, { publicTls: true });
    const machine = await mkdtemp(path.join(tmpdir(), "conveyor-worker-cli-"));
    cleanups.push(() => rm(machine, { recursive: true, force: true }));
    const tokenFile = path.join(machine, "token");
    await writeFile(tokenFile, `${tls.enroll("pi")}\n`);
    try {
      expect(await cli(machine, "worker", "join", tls.url, "--token-file", tokenFile)).toMatchObject({ code: EXIT.ok, out: "Joined. Start the worker with: conveyor worker" });
      expect(JSON.parse(await readFile(path.join(machine, "worker.json"), "utf8"))).toMatchObject({ coordinator: tls.url });
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup();
    }
  });

  test("AC-9.1 a join whose proof the coordinator cannot verify is reported as a signature problem", async () => {
    const w = await world({ publicUrl: "wss://workers.example.com/worker" });
    await w.enroll("pi");
    // A forwarder on another port: the worker signs for it, the coordinator knows only its own address.
    const forwarder = net.createServer((client) => {
      const upstream = net.connect(Number(new URL(w.listener).port), "127.0.0.1");
      client.on("error", () => upstream.destroy()).pipe(upstream).on("error", () => client.destroy()).pipe(client);
    });
    await new Promise<void>((resolve) => forwarder.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => forwarder.close());
    const address = `ws://127.0.0.1:${(forwarder.address() as net.AddressInfo).port}/worker`;
    const result = await cli(w.machine, "worker", "join", address, "--token-file", w.tokenFile);
    expect(result.code).toBe(EXIT.rejected);
    expect(result.err).toContain("could not join:");
    expect(result.err).toContain("signature");
    expect(result.err).not.toContain("unknown, expired or already used");
    expect(await Bun.file(path.join(w.machine, "worker.json")).exists()).toBe(false);
  });

  test("AC-14.1 a ws:// address that is not this machine is rejected before the token is asked for", async () => {
    const w = await world();
    for (const address of ["ws://workers.example.com:7789/worker", "ws://192.0.2.10:7789/worker", "ws://0.0.0.0:7789/worker", "ws://127.0.0.1.example.com/worker"]) {
      expect(await cli(w.machine, "worker", "join", address)).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("wss://") });
    }
    expect(await Bun.file(path.join(w.machine, "worker.json")).exists()).toBe(false);
    expect(w.store.workers().list()).toEqual([]);
    // The loopback forms pass the address check: with no token to read, the command goes on to ask for it.
    for (const address of [w.listener, `ws://[::1]:${new URL(w.listener).port}/worker`]) {
      expect((await cli(w.machine, "worker", "join", address)).err).not.toContain("wss://");
    }
  });
});
