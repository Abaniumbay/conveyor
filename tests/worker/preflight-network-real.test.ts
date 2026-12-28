// Real-Podman checks that the host check of an environment preflight goes through the same network guard as the workload of its
// launch: a host the policy refuses is refused to the check, and is never dialed. The probe is the worker's own (`probeScript`), started
// through the script launch (script environment) and the worker's own agent launch, `prepareAgentRun` (agent environment; `WorkerJobs` around it is not exercised) over the real engine, with the proxy's
// resolution and dialing seams pointing named hosts at local listeners that count connections. Skipped, with the reason, unless a
// rootless Podman and the test image are usable here (tests/support/container-engine.ts); the Real Podman CI job
// (CONVEYOR_REQUIRE_REAL_ENGINE) fails the file instead.
// Limit: the check's name resolution and dialing are pointed at local listeners through the backend's `resolve`/`dial` seams, which the worker's
// own job handling (`WorkerJobs`) cannot take; the agent workload's own attempt at a denied host goes through the same data-plane proxy as the probe.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { localBackend } from "../../src/execution/local";
import type { PreparedExecution } from "../../src/execution/types";
import { podName } from "../../src/isolation/container-launch";
import { prepareAgentRun } from "../../src/worker/agent-launch";
import { probeScript } from "../../src/worker/jobs";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(180_000);
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Behaviour = "answers" | "closed" | "stalls";
/** A local listener that counts connections: it answers bytes it does not understand, refuses them (nothing listens) or accepts and never answers. */
async function listener(behaviour: Behaviour) {
  let count = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    count += 1;
    open.add(connection);
    connection.on("error", () => undefined);
    if (behaviour === "answers") connection.on("data", () => connection.end("HTTP/1.1 400 Bad Request\r\n\r\n"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as net.AddressInfo;
  if (behaviour === "closed") await new Promise<void>((resolve) => server.close(() => resolve()));
  else cleanups.push(() => new Promise<void>((resolve) => { for (const connection of open) connection.destroy(); server.close(() => resolve()); }));
  return { port, connections: () => count };
}

interface Named { name: string; behaviour: Behaviour; allowed: boolean }

/** Runs the worker's probe for `hosts` in the launch of `kind`, under a policy that allows the hosts marked so; returns what it saw and each listener's connections. */
async function probeHosts(kind: "agent" | "script", hosts: Named[]) {
  const base = await shortTemporaryDirectory("cv-pn-", { visibleInSandbox: true, socketPath: "net/service-65535.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const listeners = new Map<string, Awaited<ReturnType<typeof listener>>>();
  const addresses = new Map<string, string>();
  for (const [index, host] of hosts.entries()) {
    listeners.set(host.name, await listener(host.behaviour));
    addresses.set(`203.0.113.${index + 1}`, host.name);
  }
  const resolve = async (host: string) => [[...addresses].find(([, name]) => name === host)?.[0] ?? "203.0.113.200"];
  const dial = (address: string, port: number) => {
    expect(port).toBe(443);
    return net.connect(listeners.get(addresses.get(address)!)!.port, "127.0.0.1");
  };
  const httpsHosts = hosts.filter((host) => host.allowed).map((host) => host.name);
  const folder = path.join(base, "ws");
  await mkdir(folder);
  await writeFile(path.join(folder, "probe.sh"), probeScript({ commands: [], hosts: hosts.map((host) => host.name) }), { mode: 0o755 });
  const user = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
  const pod = podName(kind === "agent" ? "agentcheck" : "scriptcheck", "abcd1234");
  const run = path.join(base, "run");
  let prepared: PreparedExecution;
  if (kind === "script") {
    prepared = await localBackend.script({
      confinement: "container", pod, services: [], key: "scriptcheck", folder, script: path.join(folder, "probe.sh"), interpreter: ["sh"], grants: [], hidden: [], user,
      directories: { directory: run, network: path.join(base, "net"), home: path.join(run, "home"), scratch: path.join(run, "scratch") },
      egress: { httpsHosts, resolve, dial }, runtime: { engine: "podman", owner: "preflight-network-test" }, image: { reference: TEST_IMAGE, pull: "missing" },
      environment: {}, cache: undefined, resources: undefined, graceMs: 30_000,
    } as Parameters<typeof localBackend.script>[0]);
  } else {
    const agent = path.join(run, "agent");
    const home = path.join(run, "agent-home");
    await Promise.all([agent, home].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
    const harness = path.join(base, "harness");
    await writeFile(harness, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // The worker's own agent launch, as its preflight uses it (the same spec fields, the same probe command); only the backend is wrapped,
    // to point the guard's name resolution and dialing at the local listeners. The worker's job-handling around it is not part of this test.
    const backend = { agent: (job: Parameters<typeof localBackend.agent>[0]) => localBackend.agent({ ...job, network: { ...job.network!, resolve, dial } }) };
    const result = await prepareAgentRun({
      spec: {
        job: "agentcheck", image: { reference: TEST_IMAGE, pull: "missing" }, harness: "sh", releaseManifest: null, arguments: [], environment: {}, writable: false,
        home, scratch: path.join(agent, "scratch"), result: null, emptyFolders: [], writableFolders: [], files: [], programs: {}, httpsHosts, controlPlaneHosts: [],
        mcpPort: null, relay: null, resources: {}, services: [], graceMs: 30_000,
      },
      backend, owner: "preflight-network-test", harness, argv: ["/bin/sh", "/workspace/probe.sh"], pod, signal: new AbortController().signal,
      open: () => { throw new Error("a check opens no route"); },
      folders: { directory: agent, workspace: folder, objects: folder, roots: { home }, files: [] },
    });
    if ("missing" in result) throw new Error(`the probe could not be started: ${result.missing.join(", ")}`);
    prepared = result;
  }
  cleanups.push(() => prepared.close());
  const process_ = prepared.start("");
  const read = async (stream: AsyncIterable<Uint8Array>) => { let text = ""; for await (const bytes of stream) text += new TextDecoder().decode(bytes); return text; };
  const [stdout] = await Promise.all([read(process_.stdout), read(process_.stderr), process_.exited.catch(() => 1)]);
  await prepared.close();
  const reached = Object.fromEntries(hosts.map((host) => [host.name, new RegExp(`^host ${host.name.replaceAll(".", "\\.")} ok$`, "m").test(stdout)]));
  return { reached, connections: Object.fromEntries(hosts.map((host) => [host.name, listeners.get(host.name)!.connections()])), stdout };
}

type Kind = "agent" | "script";
const reason = unusableReason(REAL_ENGINES[0]);
(reason ? describe.skip : describe)("the host check of the environment preflight goes through the network guard of its launch", () => {
  const denied = async (kind: Kind) => {
    const seen = await probeHosts(kind, [
      { name: "allowed.example.com", behaviour: "answers", allowed: true },
      { name: "denied.example.com", behaviour: "answers", allowed: false },
    ]);
    expect(seen.reached).toEqual({ "allowed.example.com": true, "denied.example.com": false });
    expect(seen.connections["denied.example.com"]).toBe(0);
    expect(seen.connections["allowed.example.com"]).toBeGreaterThan(0);
  };
  const downAndDenied = async (kind: Kind) => {
    const seen = await probeHosts(kind, [
      { name: "down.example.com", behaviour: "closed", allowed: true },
      { name: "up.example.com", behaviour: "answers", allowed: true },
      { name: "refused.example.com", behaviour: "answers", allowed: false },
    ]);
    expect(Object.entries(seen.reached).filter(([, ok]) => !ok).map(([name]) => name).sort()).toEqual(["down.example.com", "refused.example.com"]);
    expect(seen.connections["refused.example.com"]).toBe(0);
  };
  const stalls = async (kind: Kind) => {
    const seen = await probeHosts(kind, [{ name: "stalls.example.com", behaviour: "stalls", allowed: true }]);
    expect(seen.reached["stalls.example.com"]).toBe(false);
    // The host was dialed, accepted and never answered; the check ended anyway (nothing but the test's hang guard bounds it).
    expect(seen.connections["stalls.example.com"]).toBeGreaterThan(0);
  };
  test("AC-13.1 AC-14.1 AC-14.2 agent: a host the policy denies is named unreachable and never dialed; an allowed one passes", () => denied("agent"));
  test("AC-13.1 AC-14.1 AC-14.2 script: a host the policy denies is named unreachable and never dialed; an allowed one passes", () => denied("script"));
  test("AC-19.1 agent: a host that is allowed but down and one the policy denies are named, an allowed host that answers is not", () => downAndDenied("agent"));
  test("AC-19.1 script: a host that is allowed but down and one the policy denies are named, an allowed host that answers is not", () => downAndDenied("script"));
  test("AC-19.2 agent: a host that accepts and never answers does not hang the check", () => stalls("agent"));
  test("AC-19.2 script: a host that accepts and never answers does not hang the check", () => stalls("script"));

  test("AC-13.2 a launch without any allowed host gives the host check no network, and no listener is dialed", async () => {
    const seen = await probeHosts("agent", [{ name: "example.com", behaviour: "answers", allowed: false }]);
    expect(seen.reached).toEqual({ "example.com": false });
    expect(seen.connections["example.com"]).toBe(0);
  });
});
