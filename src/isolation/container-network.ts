// The network of a containerized script step. Without an egress policy the container has no network at all.
// With one, the run's forwarding endpoints (the data-plane proxy limited to the policy's `httpsHosts`) stay on the host as Unix
// sockets, and a small holder container with no network of its own turns them into loopback ports in its network namespace. The script's container joins that namespace
// (`--network container:<holder>`), so its only routes are those ports: it never joins the host network, publishes
// a port, or gets a credential relay, a control-plane proxy or an MCP route.
//
// The holder itself is `container-holder.ts`.

import { mkdir } from "node:fs/promises";
import path from "node:path";

import { startHolder, type HolderOptions } from "./container-holder";
import type { ContainerNetwork } from "./container-launch";
import { startEgressProxy, type EgressProxy } from "./egress-proxy";
import { MAX_SOCKET_PATH, type EgressInput } from "./run-network";
import { dataProxyEndpoint } from "./run-ports";

/** Run network directories owned by a live launch: two launches must never share socket names. */
const ownedDirectories = new Set<string>();

/** The run's host-side forwarding endpoints: the data-plane proxy socket. */
export interface RunForwards {
  dataSocket: string;
  /** Releases the endpoints and the directory; safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Starts what a script's run network is routed to under `directory`: the data-plane proxy limited to the
 * policy's `httpsHosts`. It never starts a credential relay, a
 * control-plane proxy or an MCP route, whatever the policy carries. One live set owns a directory at a time.
 */
export async function startRunForwards(directoryPath: string, egress: EgressInput): Promise<RunForwards> {
  const directory = path.resolve(directoryPath);
  if (ownedDirectories.has(directory)) {
    throw new Error(`the run network directory ${directory} is already in use by a live script launch; give each run its own directory`);
  }
  ownedDirectories.add(directory);
  const proxies: EgressProxy[] = [];
  const closeAll = async () => {
    try {
      await Promise.all(proxies.map((proxy) => proxy.close()));
    } finally {
      ownedDirectories.delete(directory);
    }
  };
  try {
    const dataSocket = path.join(directory, "data.sock");
    if (Buffer.byteLength(dataSocket) > MAX_SOCKET_PATH) {
      throw new Error(`cannot create an egress socket at ${dataSocket}: path is longer than ${MAX_SOCKET_PATH} bytes; use a shorter settings.artifacts directory`);
    }
    await mkdir(directory, { recursive: true });
    const seams = { ...(egress.resolve ? { resolve: egress.resolve } : {}), ...(egress.dial ? { dial: egress.dial } : {}) };
    proxies.push(await startEgressProxy({ socketPath: dataSocket, allowedHosts: egress.httpsHosts, ...seams }));
    let closed: Promise<void> | undefined;
    return { dataSocket, close: () => (closed ??= closeAll()) };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

export interface ContainerNetworkOptions {
  /** The run's private network directory; one live network owns it at a time. */
  directory: string;
  /** The caller's resolved network policy; absent when the repository declares no `agentEgress`. */
  egress: EgressInput | undefined;
  /** Ends the wait for the holder when the run is interrupted. */
  signal?: AbortSignal | undefined;
  /** The step's pod, already created: the holder is a member of it. */
  pod?: string | undefined;
  engine: HolderOptions["engine"];
}

export interface ContainerRunNetwork {
  /** What the script's container joins. */
  network: ContainerNetwork;
  /** The variables the script gets for the network: the proxy variables. */
  environment: Record<string, string>;
  /** Removes the holder and releases the forwarding endpoints; safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Sets up the network of a containerized script step. Throws when it cannot be set up: the caller never falls
 * back to another network, or the host, and nothing is left running or on disk from this call.
 */
export async function startContainerNetwork(options: ContainerNetworkOptions): Promise<ContainerRunNetwork> {
  const { egress, engine } = options;
  if (!egress) return { network: { mode: "none" }, environment: {}, close: async () => undefined };
  const forwards = await startRunForwards(options.directory, egress);
  let holder: Awaited<ReturnType<typeof startHolder>> | undefined;
  let closed: Promise<void> | undefined;
  const closeAll = async () => {
    try {
      await holder?.close();
    } finally {
      await forwards.close();
    }
  };
  try {
    const endpoint = dataProxyEndpoint();
    holder = await startHolder({
      directory: options.directory,
      forwards: [{ port: endpoint.port, socket: forwards.dataSocket }],
      signal: options.signal,
      pod: options.pod,
      engine,
    });
    return {
      network: { mode: "container", name: holder.name },
      environment: endpoint.env,
      close: () => (closed ??= closeAll()),
    };
  } catch (error) {
    await closeAll().catch(() => undefined);
    throw error;
  }
}
