import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { BRIDGE_READY, bridge as runInProcess } from "../../src/isolation/bridge";
import { confinedBridgeCommand } from "../../src/isolation/container-holder";
import { BUILD } from "../../src/version";

const cli = path.join(import.meta.dir, "../../src/cli.ts");
let root: string;
const compiledBefore = BUILD.compiled;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "confined-bridge-"));
});
afterEach(async () => {
  BUILD.compiled = compiledBefore;
  await rm(root, { recursive: true, force: true });
});

const SPEC = JSON.stringify({ forwards: [], command: ["codex"] });

describe("the confined egress wrapper's bridge command", () => {
  test("a compiled build is `<executable> __bridge <spec>`", () => {
    BUILD.compiled = true;
    const argv = confinedBridgeCommand(SPEC);
    expect(argv).toEqual([process.execPath, "__bridge", SPEC]);
    expect(argv).not.toContain("-e");
  });

  test("a source checkout keeps `process.execPath -e <inline bridge>` and names no checkout path", () => {
    BUILD.compiled = false;
    const argv = confinedBridgeCommand(SPEC);
    expect(argv.slice(0, 2)).toEqual([process.execPath, "-e"]);
    expect(argv[2]).toContain("sandbox bridge failed");
    expect(argv[3]).toBe(SPEC);
    expect(argv).toHaveLength(4);
    expect(argv.join(" ")).not.toContain(path.join(import.meta.dir, "../.."));
  });
});

describe("a bridge that is stopped while its command starts", () => {
  test("hands a stop to the command it runs and reports how that ended", async () => {
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    const before = new Set<unknown>(signals.flatMap((signal) => process.listeners(signal)));
    try {
      const status = runInProcess(JSON.stringify({ forwards: [], command: ["tail", "-f", "/dev/null"] }));
      while (process.listeners("SIGTERM").every((listener) => before.has(listener))) await Bun.sleep(1);
      for (const listener of process.listeners("SIGTERM")) if (!before.has(listener)) listener("SIGTERM");
      expect(await status).toBe(143);
    } finally {
      for (const signal of signals) {
        for (const listener of process.listeners(signal)) if (!before.has(listener)) process.off(signal, listener);
      }
    }
  });

  for (const compiled of [true, false]) {
    test(`passes the stop on and leaves nothing running (${compiled ? "the subcommand" : "the inline program"})`, async () => {
      // The command stops the bridge as its first act, so the signal can arrive before the bridge has done anything else.
      const spec = JSON.stringify({ forwards: [], command: ["/bin/sh", "-c", "kill -TERM $PPID; exec tail -f /dev/null"] });
      const argv = compiled ? [process.execPath, cli, "__bridge", spec] : confinedBridgeCommand(spec);
      for (let round = 0; round < 5; round++) {
        const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        // The output closes only when the command ended too.
        const [code] = await Promise.all([child.exited, new Response(child.stdout).text()]);
        expect(code).toBe(143);
      }
    }, 30_000);
  }
});

async function bridge(spec: unknown): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn([process.execPath, cli, "__bridge", JSON.stringify(spec)], { stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, stdout };
}

describe("the `__bridge` command", () => {
  test("forwards a declared port to its socket (real sockets)", async () => {
    const socket = path.join(root, "up.sock");
    const upstream = net.createServer((client) => client.on("data", (data) => client.end(`echo:${data}`)));
    await new Promise<void>((ok) => upstream.listen(socket, ok));
    const probe = net.createServer();
    await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise((ok) => probe.close(ok));
    const client = `const w=()=>require("node:net").connect(${port},"127.0.0.1").on("connect",function(){this.write("ping");this.on("data",d=>{console.log(String(d));process.exit(0)})}).on("error",()=>setTimeout(w,50));w()`;
    const result = await bridge({ forwards: [{ port, socket }], command: [process.execPath, "-e", client] });
    upstream.close();
    expect(result.stdout).toContain("echo:ping");
    expect(result.code).toBe(0);
  });

  test("exits with the agent's exit code", async () => {
    expect((await bridge({ forwards: [], command: ["sh", "-c", "exit 7"] })).code).toBe(7);
  });

  test("exits with 128 plus the signal number when the agent is killed", async () => {
    expect((await bridge({ forwards: [], command: ["sh", "-c", "kill -TERM $$"] })).code).toBe(128 + 15);
    expect((await bridge({ forwards: [], command: ["sh", "-c", "kill -KILL $$"] })).code).toBe(128 + 9);
  });
});

describe("the holder mode: no command, only the forwards", () => {
  for (const compiled of [true, false]) {
    test(`${compiled ? "a compiled build" : "a source checkout"} prints the ready line, forwards a loopback port to a Unix socket and keeps running`, async () => {
      BUILD.compiled = compiled;
      const socket = path.join(root, "up.sock");
      const upstream = net.createServer((client) => client.on("data", (data) => client.end(`echo:${data}`)));
      await new Promise<void>((ok) => upstream.listen(socket, ok));
      const probe = net.createServer();
      await new Promise<void>((ok) => probe.listen(0, "127.0.0.1", ok));
      const port = (probe.address() as net.AddressInfo).port;
      await new Promise((ok) => probe.close(ok));
      const spec = JSON.stringify({ forwards: [{ port, socket }], command: [] });
      // The compiled holder runs `<executable> __bridge`, which a test process runs through the source entry point.
      const argv = compiled ? [process.execPath, cli, "__bridge", spec] : confinedBridgeCommand(spec);
      expect(confinedBridgeCommand(spec, "/x").slice(0, 2)).toEqual(compiled ? ["/x", "__bridge"] : ["/x", "-e"]);
      const holder = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      try {
        const reader = holder.stdout.getReader();
        let seen = "";
        while (!seen.includes(BRIDGE_READY)) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error(`holder exited: ${await new Response(holder.stderr).text()}`);
          seen += new TextDecoder().decode(chunk.value);
        }
        reader.releaseLock();
        const answer = await new Promise<string>((ok, no) => {
          const client = net.connect(port, "127.0.0.1", () => client.write("ping"));
          client.on("data", (data) => ok(String(data)));
          client.on("error", no);
        });
        expect(answer).toBe("echo:ping");
        expect(holder.exitCode).toBeNull();
        // Closing the holder's stdin (the launcher's end, or its crash) ends the holder on its own.
        holder.stdin.end();
        expect(await holder.exited).toBe(0);
      } finally {
        holder.kill();
        await holder.exited;
        upstream.close();
      }
    });
  }
});
