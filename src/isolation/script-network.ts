import { mkdir } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";
import { startEgressProxy, type EgressProxy } from "./egress-proxy";
import { MAX_SOCKET_PATH, type EgressInput } from "./run-network";
import { findOnPath, sandboxCommand, type AgentFilesystemPlan } from "./sandbox";
import { startTcpRelay } from "./tcp-relay";

export interface ScriptLaunchOptions {
  /** Directory for the run's forwarding sockets. */
  directory: string;
  /** The caller's resolved network policy; absent when the repository declares no `agentEgress`. */
  egress: EgressInput | undefined;
  /** The prepared filesystem plan the script runs in. */
  filesystem: AgentFilesystemPlan;
  argv: readonly string[];
  env: Record<string, string>;
}

export interface ScriptLaunch {
  argv: string[];
  env: Record<string, string>;
  /** Releases the run's forwarding endpoints; safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Exposes host sockets to the in-namespace bridge by binding them just before the plan's final
 * read-only root remount (after it no mount point could be created).
 */
function exposeSockets(plan: AgentFilesystemPlan, sockets: readonly string[]): AgentFilesystemPlan {
  const extra: string[] = [];
  const directories = new Set<string>();
  for (const socket of sockets) {
    const target = path.resolve(socket);
    const chain: string[] = [];
    for (let parent = path.dirname(target); parent !== "/" && !directories.has(parent); parent = path.dirname(parent)) chain.unshift(parent);
    for (const directory of chain) {
      directories.add(directory);
      if (!directory.startsWith("/usr/") && directory !== "/tmp") extra.push("--dir", directory);
    }
    extra.push("--ro-bind", resolveFilesystemPath(socket), target);
  }
  const mounts = [...plan.mounts];
  let at = mounts.length;
  for (let index = mounts.length - 2; index >= 0; index -= 1) {
    if (mounts[index] === "--remount-ro" && mounts[index + 1] === "/") {
      at = index;
      break;
    }
  }
  mounts.splice(at, 0, ...extra);
  return { mounts };
}

/**
 * Launches a script in a prepared filesystem. With an egress policy the script gets its own network
 * namespace whose only routes are the data-plane proxy and the declared local services; without one
 * it keeps the host network. It never gets a credential relay, a control-plane proxy or an MCP route,
 * whatever the policy carries.
 */
export async function startScriptLaunch(options: ScriptLaunchOptions): Promise<ScriptLaunch> {
  const { directory, egress, filesystem } = options;
  if (!egress) {
    const bubblewrap = findOnPath("bwrap", options.env.PATH);
    if (!bubblewrap) throw new Error("script confinement requires bubblewrap on PATH; install it (for example: sudo apt install bubblewrap) and run `conveyor doctor`");
    return {
      argv: [bubblewrap, "--unshare-pid", "--die-with-parent", ...filesystem.mounts, "--", ...options.argv],
      env: resolvePathEnvironment(options.env),
      close: async () => undefined,
    };
  }
  const dataSocket = path.join(directory, "data.sock");
  const services = egress.localServices ?? [];
  const sockets = [dataSocket, ...services.flatMap((service) => "tcp" in service ? [path.join(directory, `service-${service.port}.sock`)] : [])];
  for (const socket of sockets) {
    if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
      throw new Error(`cannot create an egress socket at ${socket}: path is longer than ${MAX_SOCKET_PATH} bytes; use a shorter settings.artifacts directory`);
    }
  }
  await mkdir(directory, { recursive: true });
  const proxies: EgressProxy[] = [];
  const closeAll = () => Promise.all(proxies.map((proxy) => proxy.close())).then(() => undefined);
  try {
    const localServices: { port: number; socket: string }[] = [];
    for (const service of services) {
      if ("socket" in service) {
        localServices.push(service);
        continue;
      }
      const relay = await startTcpRelay({ socketPath: path.join(directory, `service-${service.port}.sock`), ...service.tcp });
      proxies.push(relay);
      localServices.push({ port: service.port, socket: relay.socketPath });
    }
    const seams = { ...(egress.resolve ? { resolve: egress.resolve } : {}), ...(egress.dial ? { dial: egress.dial } : {}) };
    proxies.push(await startEgressProxy({ socketPath: dataSocket, allowedHosts: egress.httpsHosts, ...seams }));
    const sandboxed = sandboxCommand({
      argv: options.argv,
      env: { ...options.env, ...egress.localServiceEnvironment },
      dataProxySocket: dataSocket,
      ...(localServices.length > 0 ? { localServices } : {}),
      filesystem: exposeSockets(filesystem, [dataSocket, ...localServices.map((service) => service.socket)]),
    });
    let closed: Promise<void> | undefined;
    return { argv: sandboxed.argv, env: sandboxed.env, close: () => (closed ??= closeAll()) };
  } catch (error) {
    await closeAll();
    throw error;
  }
}
