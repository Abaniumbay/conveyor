// The holder of a containerized run's network: a small container with no network of its own whose bridge turns
// the run's host Unix sockets into loopback ports in its network namespace. A run's container joins that
// namespace (`--network container:<holder>`), so its only routes are those ports.
//
// The holder runs the run's own image, which is already local, with Conveyor's executable mounted read-only: the
// run's container, and the image the repository chose, gain no Conveyor tooling, but the holder needs an
// executable that runs in that image (a glibc image for the packaged Bun).

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { BRIDGE_READY } from "./bridge";
import { NETWORK_HOLDER_PREFIX, removeContainer, renderContainerArgv, type ContainerMount } from "./container-launch";
import type { ContainerEngine } from "./image-preparation";
import { INTERNAL } from "../self";
import { BUILD } from "../version";

/** Where the holder sees Conveyor's executable. */
const HOLDER_EXECUTABLE = "/conveyor-bridge";

export interface HolderOptions {
  /** The run's private network directory: the holder's environment file lies in it and it is mounted read-only. */
  directory: string;
  /** The loopback ports the holder listens on and the host sockets they reach. */
  forwards: readonly { port: number; socket: string }[];
  /** Forwarded sockets outside `directory`: each is mounted read-only at its own path in the holder. */
  extraSockets?: readonly string[];
  /** Ends the wait for the holder when the run is interrupted. */
  signal?: AbortSignal | undefined;
  /** The pod the holder joins: the run's pod must already exist. A member of a pod can only join the network of a container of the same pod. */
  pod?: string | undefined;
  engine: {
    engine: ContainerEngine;
    ociRuntime?: string | undefined;
    /** Marks the holder as its starter's own. */
    owner?: string | undefined;
    /** The engine client's executable and the environment it runs with. */
    executable: string;
    env: Record<string, string>;
    /** The already prepared image and platform the holder starts from. */
    image: string;
    platform: string;
    user: { uid: number; gid: number };
    /** Bounds each engine call that removes the holder. */
    timeoutMs: number;
    /** Bounds the wait for the holder to start and listen. */
    readyTimeoutMs: number;
  };
}

export interface Holder {
  /** The container the run's container joins. */
  name: string;
  /** Removes the holder; safe to call more than once, and again after it failed. */
  close(): Promise<void>;
}

/** Reads the holder's output until it says it is ready; rejects when it exits or stays silent for `timeoutMs`. */
async function awaitReady(child: Bun.Subprocess<"pipe", "pipe", "pipe">, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const failure = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`did not start listening within ${timeoutMs}ms`)), timeoutMs); });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    onAbort = () => reject(new Error("was interrupted before it was ready"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const ready = (async () => {
    const decoder = new TextDecoder();
    let seen = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        const reason = (await failure).trim();
        throw new Error(`exited before it was ready (exit ${await child.exited})${reason ? `: ${reason.split("\n").slice(-5).join(" ")}` : ""}`);
      }
      seen += decoder.decode(chunk.value, { stream: true });
      if (seen.includes(BRIDGE_READY)) return;
    }
  })();
  try {
    await Promise.race([ready, timeout, aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/**
 * Starts the holder and waits until it listens. Throws when it cannot be started; nothing is then left running.
 */
export async function startHolder(options: HolderOptions): Promise<Holder> {
  const { engine } = options;
  const name = `${NETWORK_HOLDER_PREFIX}${randomBytes(6).toString("hex")}`;
  let holder: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let closing: Promise<void> | undefined;
  let closed = false;
  const closeHolder = async () => {
    try {
      holder?.stdin.end();
      if (holder) await removeContainer(engine.engine, engine.executable, name, engine.env, engine.timeoutMs);
    } finally {
      // Only the engine's client is left to end. An ordinary signal is passed on to the container, so a client whose
      // container could not be removed lives on and keeps its starter's process from ever ending.
      holder?.kill("SIGKILL");
      await holder?.exited;
    }
  };
  // Calls at the same time share one removal; a failed one is never replayed, the next call removes afresh.
  const close = (): Promise<void> => {
    if (closed) return Promise.resolve();
    return (closing ??= closeHolder().then(
      () => { closed = true; },
      (error: unknown) => { closing = undefined; throw error; },
    ));
  };
  try {
    const spec = JSON.stringify({ forwards: options.forwards, command: [] });
    const directory = resolveFilesystemPath(path.resolve(options.directory));
    const environmentFile = path.join(directory, "holder-environment");
    await writeFile(environmentFile, "", { mode: 0o600 });
    const sockets: ContainerMount[] = (options.extraSockets ?? []).map((socket) => ({ source: resolveFilesystemPath(socket), target: path.resolve(socket), readOnly: true }));
    const argv = [engine.executable, ...renderContainerArgv({
      engine: engine.engine,
      ociRuntime: engine.ociRuntime,
      owner: engine.owner,
      name,
      pod: options.pod,
      image: engine.image,
      platform: engine.platform,
      workdir: "/",
      mounts: [
        { source: directory, target: directory, readOnly: true },
        ...sockets,
        { source: resolveFilesystemPath(process.execPath), target: HOLDER_EXECUTABLE, readOnly: true },
      ],
      network: { mode: "none" },
      environment: {},
      environmentFile,
      user: engine.user,
      command: confinedBridgeCommand(spec, HOLDER_EXECUTABLE),
    })];
    holder = Bun.spawn(argv, { env: engine.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      await awaitReady(holder, engine.readyTimeoutMs, options.signal);
    } catch (error) {
      throw new Error(`the run network of the container could not be set up: the holder container ${name} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return { name, close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

/**
 * The bridge command inside the confined filesystem. A compiled build runs its own executable's
 * `__bridge` (the executable is mounted read-only; no source checkout exists). From a source checkout
 * the inline program keeps the checkout unmounted and hidden from the agent.
 */
export function confinedBridgeCommand(spec: string, executable: string = process.execPath): string[] {
  return BUILD.compiled ? [executable, INTERNAL.bridge, spec] : [executable, "-e", BRIDGE_PROGRAM, spec];
}

// The egress bridge must run inside the network namespace, but mounting Conveyor's source tree to
// start it would reveal the service checkout to the agent.  Keep this tiny dependency-free bridge
// inline instead.
const BRIDGE_PROGRAM = `const net=require("node:net");const spec=JSON.parse(process.argv[1]);const forward=(e)=>new Promise((ok,no)=>{const s=net.createServer(c=>{const u=net.connect(e.socket);c.on("error",()=>u.destroy());u.on("error",()=>c.destroy());c.pipe(u);u.pipe(c);c.on("close",()=>u.destroy());u.on("close",()=>c.destroy())});s.once("error",no);s.listen(e.port,"127.0.0.1",ok)});Promise.all(spec.forwards.map(forward)).then(()=>{if(spec.command.length===0){console.log(${JSON.stringify(BRIDGE_READY)});return new Promise(()=>{process.stdin.on("end",()=>process.exit(0));process.stdin.on("close",()=>process.exit(0));process.stdin.resume()})}let c;for(const s of ["SIGTERM","SIGINT","SIGHUP"])process.on(s,()=>c?.kill(s));c=Bun.spawn(spec.command,{stdin:"inherit",stdout:"inherit",stderr:"inherit",env:process.env});return c.exited.then(x=>process.exit(c.signalCode?128+({SIGTERM:15,SIGINT:2,SIGHUP:1,SIGKILL:9}[c.signalCode]??1):x))}).catch(e=>{console.error("sandbox bridge failed: "+e.message);process.exit(125)})`;
