import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import type { ConveyorConfig } from "../../src/config/load";
import { agentEgressFor } from "../../src/isolation/agent-egress";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { MAX_SOCKET_PATH, type EgressInput } from "../../src/isolation/run-network";
import { agentFilesystemPlan } from "../../src/isolation/sandbox";
import { startScriptLaunch, type ScriptLaunch } from "../../src/isolation/script-network";
import { bwrapUnavailableReason } from "../support/bwrap";
import { startRelayUpstream } from "../support/relay-upstream";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED script network tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
setDefaultTimeout(30_000);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function config(agentEgress: unknown, artifacts = "/data/artifacts", listen = "127.0.0.1:8123"): ConveyorConfig {
  return {
    web: { listen },
    settings: { artifacts },
    repositories: { app: { agentEgress }, legacy: {} },
  } as unknown as ConveyorConfig;
}

function listen(label: string): Promise<{ port: number; connections: () => number }> {
  let count = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    count += 1;
    open.add(connection);
    connection.once("close", () => open.delete(connection));
    connection.on("data", (chunk) => connection.write(`${label}:${chunk}`));
    connection.on("error", () => {});
  });
  cleanups.push(() => new Promise<void>((resolve) => { for (const connection of open) connection.destroy(); server.close(() => resolve()); }));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as net.AddressInfo).port, connections: () => count }));
  });
}

function listenUnix(socket: string, label: string): Promise<{ connections: () => number }> {
  let count = 0;
  const server = net.createServer((connection) => {
    count += 1;
    connection.on("data", (chunk) => connection.write(`${label}:${chunk}`));
    connection.on("error", () => {});
  });
  cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve({ connections: () => count }));
  });
}

async function directory(prefix: string, socketPath?: string): Promise<string> {
  const created = await shortTemporaryDirectory(prefix, { visibleInSandbox: true, ...(socketPath ? { socketPath } : {}) });
  cleanups.push(() => rm(created, { recursive: true, force: true }));
  return created;
}

const env = () => ({ PATH: process.env.PATH ?? "" });

/** A prepared plan over fresh workspace/artifacts/home/scratch directories under `base`. */
async function plan(base?: string) {
  const root = base ?? (await directory("conveyor-script-"));
  const directories = Object.fromEntries(["workspace", "artifacts", "home", "scratch"].map((name) => {
    const full = path.join(root, name);
    mkdirSync(full, { recursive: true });
    return [name, full];
  })) as Record<"workspace" | "artifacts" | "home" | "scratch", string>;
  return { root, ...directories, plan: agentFilesystemPlan({ command: process.execPath, env: env(), ...directories }) };
}

/** A run network directory deliberately outside the prepared plan's mounts. */
const networkDirectory = async () => path.join(await directory("conveyor-net-", "net/service-45433.sock"), "net");

interface Probe { stdout: string; stderr: string; code: number }

async function run(launch: ScriptLaunch): Promise<Probe> {
  const child = Bun.spawn(launch.argv, { env: launch.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout: stdout.trim(), stderr, code };
}

async function launch(egress: EgressInput | undefined, script: string, args: string[] = [], options: { directory?: string; base?: Awaited<ReturnType<typeof plan>> } = {}) {
  const prepared = options.base ?? (await plan());
  const started = await startScriptLaunch({
    directory: options.directory ?? (await networkDirectory()),
    egress,
    filesystem: prepared.plan,
    argv: [process.execPath, "-e", script, ...args],
    env: env(),
  });
  cleanups.push(() => started.close());
  return started;
}

const CONNECT_DIRECT = `
  const connect = (port, host, ms = 1500) => new Promise((resolve) => {
    const net = require("node:net");
    const socket = net.connect(port, host);
    const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, ms);
    socket.on("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });
    socket.on("error", () => { clearTimeout(timer); resolve("error"); });
  });
`;

const NAMESPACE_PROBE = `${CONNECT_DIRECT}
  (async () => {
    const fs = require("node:fs");
    const interfaces = fs.readFileSync("/proc/net/dev", "utf8").split("\\n").slice(2).map((line) => line.split(":")[0].trim()).filter(Boolean);
    const [host, port] = process.argv.slice(1);
    console.log(JSON.stringify({ ns: fs.readlinkSync("/proc/self/ns/net"), interfaces, direct: await connect(Number(port), host) }));
    process.exit(0);
  })();
`;

/** CONNECTs through HTTPS_PROXY to each target and prints the statuses (and the tunnelled reply for `tunnel`). */
const CONNECT_PROBE = `
  const net = require("node:net");
  const proxy = new URL(process.env.HTTPS_PROXY);
  const attempt = (target, tunnel) => new Promise((resolve) => {
    const socket = net.connect(Number(proxy.port), proxy.hostname);
    let raw = "";
    let status;
    socket.on("error", () => resolve("error"));
    socket.on("connect", () => socket.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n"));
    socket.on("data", (chunk) => {
      raw += chunk.toString();
      if (status === undefined && raw.includes("\\r\\n\\r\\n")) {
        status = raw.split(" ")[1];
        if (status === "200" && tunnel) { raw = ""; socket.write("ping"); return; }
        socket.destroy(); resolve(status);
      } else if (status === "200" && raw.length > 0) { socket.destroy(); resolve(status + ":" + raw); }
    });
  });
  (async () => {
    const results = {};
    for (const target of process.argv.slice(1)) results[target] = await attempt(target, true);
    console.log(JSON.stringify(results));
    process.exit(0);
  })();
`;

function seams() {
  const dialed: Array<[string, number]> = [];
  let echoPort = 0;
  return {
    dialed,
    async start() {
      const echo = await listen("pong");
      echoPort = echo.port;
    },
    resolve: async () => ["203.0.113.7"],
    dial: (address: string, port: number) => {
      dialed.push([address, port]);
      return net.connect(echoPort, "127.0.0.1");
    },
  };
}

async function allowing(httpsHosts: string[], resolvedHttpsHosts?: string[]) {
  const offline = seams();
  await offline.start();
  const egress = agentEgressFor(config({ httpsHosts }), "app", { ...(resolvedHttpsHosts ? { resolvedHttpsHosts } : {}) })!;
  return { offline, egress: { ...egress, resolve: offline.resolve, dial: offline.dial } as EgressInput };
}

const hostNamespace = () => readlinkSync("/proc/self/ns/net");

describeSandbox("script launch with egress: its own network namespace", () => {
  test("AC-1.1: the namespace differs from the host's, has only a loopback and cannot reach a host listener", async () => {
    const host = await listen("host");
    const egress = agentEgressFor(config({ httpsHosts: [] }), "app", {})!;
    const probe = await run(await launch(egress, NAMESPACE_PROBE, ["127.0.0.1", String(host.port)]));
    expect(probe.code).toBe(0);
    const seen = JSON.parse(probe.stdout);
    expect(seen.ns).not.toBe(hostNamespace());
    expect(seen.interfaces).toEqual(["lo"]);
    expect(seen.direct).toBe("error");
    expect(host.connections()).toBe(0);
  });

  test("AC-1.2: an empty allowlist without services still gets a private namespace and no route out", async () => {
    const egress = agentEgressFor(config({}), "app", {})!;
    expect(egress.httpsHosts).toEqual([]);
    const probe = await run(await launch(egress, NAMESPACE_PROBE, ["203.0.113.7", "443"]));
    const seen = JSON.parse(probe.stdout);
    expect(seen.ns).not.toBe(hostNamespace());
    expect(["error", "timeout"]).toContain(seen.direct);
  });
});

describeSandbox("script launch: the data-plane proxy", () => {
  test("AC-2.1: a listed host is tunnelled through the proxy named in the script's environment", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const started = await launch(egress, CONNECT_PROBE, ["api.example.com:443"]);
    expect(started.env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    for (const name of ["HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]) expect(started.env[name]).toBe(started.env.HTTPS_PROXY);
    const probe = await run(started);
    expect(probe.code).toBe(0);
    expect(JSON.parse(probe.stdout)).toEqual({ "api.example.com:443": "200:pong:ping" });
    expect(offline.dialed).toEqual([["203.0.113.7", 443]]);
  });

  test("AC-2.2: the allowlist is the caller-resolved list, not the repository's own", async () => {
    const { offline, egress } = await allowing(["repo.example.com"], ["resolved.example.com"]);
    const probe = await run(await launch(egress, CONNECT_PROBE, ["resolved.example.com:443", "repo.example.com:443"]));
    const seen = JSON.parse(probe.stdout);
    expect(seen["resolved.example.com:443"]).toBe("200:pong:ping");
    expect(seen["repo.example.com:443"]).toBe("403");
    expect(offline.dialed).toEqual([["203.0.113.7", 443]]);
  });

  test("AC-3.1: destinations outside the allowlist are refused with 403 and never dialed", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const targets = ["other.example.com:443", "sub.api.example.com:443", "API.example.com:443", "api.example.com:8443", "93.184.216.34:443"];
    const probe = await run(await launch(egress, CONNECT_PROBE, targets));
    const seen = JSON.parse(probe.stdout);
    for (const target of targets) expect([target, seen[target]]).toEqual([target, "403"]);
    expect(offline.dialed).toEqual([]);
  });

  test("AC-3.2: a script cannot reach a destination directly, ignoring the proxy", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const host = await listen("host");
    const probe = await run(await launch(egress, `${CONNECT_DIRECT}
      (async () => {
        console.log(JSON.stringify([await connect(Number(process.argv[1]), "127.0.0.1"), await connect(443, "203.0.113.7")]));
        process.exit(0);
      })();`, [String(host.port)]));
    const [toHost, toExternal] = JSON.parse(probe.stdout);
    expect(toHost).toBe("error");
    expect(["error", "timeout"]).toContain(toExternal);
    expect(host.connections()).toBe(0);
    expect(offline.dialed).toEqual([]);
  });
});

describeSandbox("script launch: declared local services", () => {
  const SERVICE_PROBE = `${CONNECT_DIRECT}
    const net = require("node:net");
    const talk = (port) => new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 1500);
      socket.on("connect", () => socket.write("ping"));
      socket.on("data", (chunk) => { clearTimeout(timer); socket.destroy(); resolve(chunk.toString()); });
      socket.on("error", () => { clearTimeout(timer); resolve("denied"); });
    });
    (async () => {
      const [service, other] = process.argv.slice(1).map(Number);
      console.log(JSON.stringify({ reply: await talk(service), other: other ? await connect(other, "127.0.0.1") : undefined, env: process.env }));
      process.exit(0);
    })();
  `;

  test("AC-4.1: a loopback TCP service answers at its endpoint with its variables; an undeclared listener does not", async () => {
    const declared = await listen("declared");
    const undeclared = await listen("undeclared");
    const egress = agentEgressFor(config({
      httpsHosts: [],
      localServices: [{ name: "cache", tcp: `127.0.0.1:${declared.port}`, endpoint: "127.0.0.1:45433", environment: { CACHE_URL: "redis://127.0.0.1:45433" } }],
    }), "app", {})!;
    const probe = await run(await launch(egress, SERVICE_PROBE, ["45433", String(undeclared.port)]));
    expect(probe.code).toBe(0);
    const seen = JSON.parse(probe.stdout);
    expect(seen.reply).toBe("declared:ping");
    expect(seen.env.CACHE_URL).toBe("redis://127.0.0.1:45433");
    expect(seen.other).toBe("error");
    expect(undeclared.connections()).toBe(0);
  });

  test("AC-4.2: a Unix-socket service outside the prepared plan is reachable at its endpoint", async () => {
    const serviceDirectory = await directory("conveyor-svc-", "pg.sock");
    const socket = path.join(serviceDirectory, "pg.sock");
    const server = await listenUnix(socket, "unix");
    const egress = agentEgressFor(config({
      httpsHosts: [],
      localServices: [{ name: "pg", socket, endpoint: "127.0.0.1:45434", environment: { PGHOST: "127.0.0.1" } }],
    }), "app", {})!;
    const probe = await run(await launch(egress, SERVICE_PROBE, ["45434"]));
    const seen = JSON.parse(probe.stdout);
    expect(seen.reply).toBe("unix:ping");
    expect(seen.env.PGHOST).toBe("127.0.0.1");
    expect(server.connections()).toBe(1);
  });

  test("AC-4.3: with no declared services no service port is open and no service variable is set", async () => {
    const egress = agentEgressFor(config({ httpsHosts: [] }), "app", {})!;
    const probe = await run(await launch(egress, SERVICE_PROBE, ["45433"]));
    const seen = JSON.parse(probe.stdout);
    expect(seen.reply).toBe("denied");
    expect(Object.keys(seen.env).filter((key) => /URL|HOST|PORT/.test(key) && !/proxy/i.test(key))).toEqual([]);
  });
});

describeSandbox("script launch: no MCP route, credential relay or control plane", () => {
  test("AC-5.1: with allowLoopbackMcp the script launch forwards no MCP port and exposes no MCP socket", async () => {
    const shared = await directory("conveyor-mcp-", "mcp.sock");
    const mcpSocket = mcpSocketPath(shared);
    const server = await listenUnix(mcpSocket, "mcp");
    const mcpPort = 45_555;
    const egress = agentEgressFor(config({ allowLoopbackMcp: true, httpsHosts: [] }, shared, `127.0.0.1:${mcpPort}`), "app", {})!;
    expect(egress.mcp).toEqual({ port: mcpPort, socket: mcpSocket });
    // The run's own artifacts directory lies below the shared one, which therefore stays unmounted.
    const base = await plan(path.join(shared, "run"));
    const started = await launch(egress, `${CONNECT_DIRECT}
      (async () => {
        const fs = require("node:fs");
        console.log(JSON.stringify({ port: await connect(Number(process.argv[1]), "127.0.0.1"), socket: fs.existsSync(process.argv[2]) }));
        process.exit(0);
      })();`, [String(mcpPort), mcpSocket], { base });
    const spec = JSON.parse(started.argv[started.argv.length - 1]!) as { forwards: Array<{ port: number; socket: string }> };
    expect(spec.forwards.filter((forward) => forward.port === mcpPort || forward.socket === mcpSocket)).toEqual([]);
    expect(JSON.parse((await run(started)).stdout)).toEqual({ port: "error", socket: false });
    expect(server.connections()).toBe(0);
  });

  test("AC-6.1: a relay in the policy starts no relay, forwards no relay port and sets no relay variables", async () => {
    const upstream = await startRelayUpstream();
    cleanups.push(() => upstream.close());
    let reads = 0;
    const egress: EgressInput = {
      httpsHosts: [],
      relay: { upstream: `https://localhost:${upstream.port}`, credential: () => { reads += 1; return "secret"; }, ca: upstream.cert },
    };
    const networkPath = await networkDirectory();
    const started = await launch(egress, `${CONNECT_DIRECT}
      (async () => {
        console.log(JSON.stringify({ relay: await connect(3140, "127.0.0.1"), env: process.env }));
        process.exit(0);
      })();`, [], { directory: networkPath });
    const seen = JSON.parse((await run(started)).stdout);
    expect(seen.relay).toBe("error");
    expect(seen.env.CONVEYOR_RELAY_URL).toBeUndefined();
    expect(seen.env.CONVEYOR_RELAY_PLACEHOLDER).toBeUndefined();
    expect(existsSync(path.join(networkPath, "relay.sock"))).toBe(false);
    expect(upstream.connections()).toBe(0);
    expect(reads).toBe(0);
  });

  test("AC-6.2: there is no control-plane proxy or token; the control-plane host is just another denied host", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const networkPath = await networkDirectory();
    const started = await launch({ ...egress, controlPlaneHosts: ["model.example.com"] }, CONNECT_PROBE, ["model.example.com:443"], { directory: networkPath });
    for (const [name, value] of Object.entries(started.env)) {
      if (/proxy/i.test(name)) expect([name, value.includes("conveyor:") || value.includes("@")]).toEqual([name, false]);
    }
    expect(existsSync(path.join(networkPath, "control.sock"))).toBe(false);
    expect(readdirSync(networkPath)).toEqual(["data.sock"]);
    expect(JSON.parse((await run(started)).stdout)).toEqual({ "model.example.com:443": "403" });
    expect(offline.dialed).toEqual([]);
  });
});

describeSandbox("script launch without agentEgress: filesystem only", () => {
  test("AC-7.1: the script shares the host network and gets no bridge or proxy variables", async () => {
    expect(agentEgressFor(config({}), "legacy", {})).toBeUndefined();
    const host = await listen("host");
    const started = await launch(undefined, `${CONNECT_DIRECT}
      (async () => {
        console.log(JSON.stringify({ ns: require("node:fs").readlinkSync("/proc/self/ns/net"), direct: await connect(Number(process.argv[1]), "127.0.0.1"), env: process.env }));
        process.exit(0);
      })();`, [String(host.port)]);
    expect(started.argv.slice(0, started.argv.indexOf("--"))).not.toContain("--unshare-net");
    expect(started.argv.slice(started.argv.indexOf("--") + 1).slice(0, 2)).toEqual([process.execPath, "-e"]);
    expect(started.env.HTTPS_PROXY).toBeUndefined();
    const seen = JSON.parse((await run(started)).stdout);
    expect(seen.ns).toBe(hostNamespace());
    expect(seen.direct).toBe("connected");
    expect(host.connections()).toBe(1);
    expect(Object.keys(seen.env).filter((key) => /proxy/i.test(key))).toEqual([]);
  });

  test("AC-7.2: the prepared plan still applies, and close() is trivially repeatable", async () => {
    const outside = await directory("conveyor-outside-");
    writeFileSync(path.join(outside, "secret.txt"), "outside");
    const base = await plan();
    writeFileSync(path.join(base.workspace, "inside.txt"), "inside");
    const networkPath = await networkDirectory();
    const started = await launch(undefined, `
      const fs = require("node:fs");
      const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return "missing"; } };
      console.log(JSON.stringify([read(process.argv[1]), read(process.argv[2])]));
    `, [path.join(outside, "secret.txt"), path.join(base.workspace, "inside.txt")], { base, directory: networkPath });
    expect(JSON.parse((await run(started)).stdout)).toEqual(["missing", "inside"]);
    await started.close();
    await started.close();
    expect(existsSync(networkPath)).toBe(false);
  });
});

describeSandbox("script launch cleanup", () => {
  const withService = async () => {
    const declared = await listen("declared");
    return agentEgressFor(config({ httpsHosts: [], localServices: [{ name: "cache", tcp: `127.0.0.1:${declared.port}`, endpoint: "127.0.0.1:45433" }] }), "app", {})!;
  };

  const refused = (socket: string) => new Promise<string>((resolve) => {
    const connection = net.connect(socket);
    connection.on("connect", () => { connection.destroy(); resolve("connected"); });
    connection.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
  });

  test("AC-8.1: close() releases the data proxy and service relay sockets, repeatably", async () => {
    const networkPath = await networkDirectory();
    const started = await launch(await withService(), "", [], { directory: networkPath });
    const sockets = ["data.sock", "service-45433.sock"].map((name) => path.join(networkPath, name));
    expect(readdirSync(networkPath).sort()).toEqual(["data.sock", "service-45433.sock"]);
    expect(await refused(sockets[0]!)).toBe("connected");
    await started.close();
    expect(readdirSync(networkPath)).toEqual([]);
    for (const socket of sockets) expect(["ENOENT", "ECONNREFUSED"]).toContain(await refused(socket));
    await started.close();
  });

  test("AC-8.2: a launch that fails to start leaves no socket behind", async () => {
    const egress = await withService();
    // (a) the data socket path is too long
    const tooLong = path.join(await networkDirectory(), "x".repeat(MAX_SOCKET_PATH));
    const prepared = await plan();
    await expect(startScriptLaunch({ directory: tooLong, egress, filesystem: prepared.plan, argv: [process.execPath], env: env() })).rejects.toThrow(/shorter settings\.artifacts/);
    expect(existsSync(tooLong)).toBe(false);
    // (b) bubblewrap cannot be found once the proxies are running
    const networkPath = await networkDirectory();
    await expect(startScriptLaunch({ directory: networkPath, egress, filesystem: prepared.plan, argv: [process.execPath], env: { PATH: "/nonexistent" } })).rejects.toThrow(/bubblewrap/);
    expect(readdirSync(networkPath)).toEqual([]);
    expect(await refused(path.join(networkPath, "service-45433.sock"))).toBe("ENOENT");
  });

  test("AC-8.3: close() does not hang while a script holds a tunnel open", async () => {
    const { egress } = await allowing(["api.example.com"]);
    const networkPath = await networkDirectory();
    const started = await launch(egress, `
      const net = require("node:net");
      const proxy = new URL(process.env.HTTPS_PROXY);
      const socket = net.connect(Number(proxy.port), proxy.hostname);
      socket.on("connect", () => socket.write("CONNECT api.example.com:443 HTTP/1.1\\r\\nHost: api.example.com:443\\r\\n\\r\\n"));
      socket.on("data", () => console.log("tunnel-open"));
      socket.on("close", () => { console.log("tunnel-closed"); process.exit(0); });
      setTimeout(() => process.exit(3), 20000);
    `, [], { directory: networkPath });
    const child = Bun.spawn(started.argv, { env: started.env, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => child.kill());
    const reader = child.stdout.getReader();
    let output = "";
    while (!output.includes("tunnel-open")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`probe ended before opening a tunnel: ${output}`);
      output += new TextDecoder().decode(value);
    }
    const closed = await Promise.race([started.close().then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("hung"), 5000))]);
    expect(closed).toBe("closed");
    expect(existsSync(path.join(networkPath, "data.sock"))).toBe(false);
    while (!output.includes("tunnel-closed")) {
      const { value, done } = await reader.read();
      if (done) break;
      output += new TextDecoder().decode(value);
    }
    expect(output).toContain("tunnel-closed");
  });
});
