// The network of a containerized script step. Without an egress policy the container has no network at all.
// With one, the run's forwarding endpoints (the data-plane proxy limited to the policy's `httpsHosts`, one relay
// per declared local service) stay on the host as Unix sockets, and a small holder container with no network of its
// own turns them into loopback ports in its network namespace. The script's container joins that namespace
// (`--network container:<holder>`), so its only routes are those ports: it never joins the host network, publishes
// a port, or gets a credential relay, a control-plane proxy or an MCP route.
//
// The holder runs the step's own image, which is already local, with Conveyor's executable mounted read-only: the
// script's container, and the image the repository chose, gain no Conveyor tooling, but the holder needs an
// executable that runs in that image (a glibc image for the packaged Bun).

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { BRIDGE_READY } from "./bridge";
import { removeContainer, renderContainerArgv, type ContainerNetwork } from "./container-launch";
import type { ContainerEngine } from "./image-preparation";
import type { EgressInput } from "./run-network";
import { confinedBridgeCommand, dataProxyEndpoint } from "./sandbox";
import { startRunForwards } from "./script-network";

/** Where the holder sees Conveyor's executable. */
const HOLDER_EXECUTABLE = "/conveyor-bridge";

export interface ContainerNetworkOptions {
  /** The run's private network directory; one live network owns it at a time. */
  directory: string;
  /** The caller's resolved network policy; absent when the repository declares no `agentEgress`. */
  egress: EgressInput | undefined;
  /** Ends the wait for the holder when the run is interrupted. */
  signal?: AbortSignal | undefined;
  engine: {
    engine: ContainerEngine;
    ociRuntime?: string | undefined;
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

export interface ContainerRunNetwork {
  /** What the script's container joins. */
  network: ContainerNetwork;
  /** The variables the script gets for the network: the proxy variables and the declared service variables. */
  environment: Record<string, string>;
  /** Removes the holder and releases the forwarding endpoints; safe to call more than once. */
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
 * Sets up the network of a containerized script step. Throws when it cannot be set up: the caller never falls
 * back to another network, the host or Bubblewrap, and nothing is left running or on disk from this call.
 */
export async function startContainerNetwork(options: ContainerNetworkOptions): Promise<ContainerRunNetwork> {
  const { egress, engine } = options;
  if (!egress) return { network: { mode: "none" }, environment: {}, close: async () => undefined };
  const forwards = await startRunForwards(options.directory, egress);
  const name = `conveyor-net-${randomBytes(6).toString("hex")}`;
  let holder: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let closed: Promise<void> | undefined;
  const closeAll = async () => {
    try {
      holder?.stdin.end();
      if (holder) await removeContainer(engine.executable, name, engine.env, engine.timeoutMs);
    } finally {
      holder?.kill();
      await forwards.close();
    }
  };
  try {
    const endpoint = dataProxyEndpoint(forwards.localServices.map((service) => service.port));
    const spec = JSON.stringify({ forwards: [{ port: endpoint.port, socket: forwards.dataSocket }, ...forwards.localServices], command: [] });
    const directory = resolveFilesystemPath(path.resolve(options.directory));
    const environmentFile = path.join(directory, "holder-environment");
    await writeFile(environmentFile, "", { mode: 0o600 });
    const argv = [engine.executable, ...renderContainerArgv({
      engine: engine.engine,
      ociRuntime: engine.ociRuntime,
      name,
      image: engine.image,
      platform: engine.platform,
      workdir: "/",
      mounts: [
        { source: directory, target: directory, readOnly: true },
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
    return {
      network: { mode: "container", name },
      environment: { ...endpoint.env, ...egress.localServiceEnvironment },
      close: () => (closed ??= closeAll()),
    };
  } catch (error) {
    await closeAll().catch(() => undefined);
    throw error;
  }
}
