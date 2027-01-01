import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { resolvePathEnvironment } from "../../src/core/paths";
import { startProcess } from "../../src/execution/local";
import type { ExecutionBackend } from "../../src/execution/types";
import { agentLaunchCommand } from "../../src/isolation/agent-filesystem";
import { startCredentialRelay } from "../../src/isolation/credential-relay";
import type { RunRelay } from "../../src/isolation/run-network";

/**
 * An execution backend for tests of what a harness runner does around its process (the arguments it builds, the output it
 * parses, the results it returns): the harness starts on this host, in its working folder, with no confinement and no proxies. A
 * run whose policy has a credential relay gets the real relay, reached on a loopback port of this host. What a container gives a
 * run (its mounts, network and variables) is tested against the fake and the real engines, never here.
 */
/** Starts the policy's credential relay the way a run network does and exposes it on a loopback port of this host. */
async function startRelay(job: Parameters<ExecutionBackend["agent"]>[0]): Promise<{ relay: RunRelay | undefined; close: () => Promise<void> }> {
  const policy = job.network?.relay;
  if (!policy) return { relay: undefined, close: async () => undefined };
  const served = "socket" in policy ? policy : undefined;
  const own = "socket" in policy ? undefined : policy;
  const socketPath = served?.socket ?? path.join(job.directory, "relay.sock");
  const placeholder = served?.placeholder ?? `${("placeholderPrefix" in policy ? policy.placeholderPrefix : undefined) ?? ""}${randomBytes(32).toString("base64url")}`;
  const relay = own ? await startCredentialRelay({
    socketPath, upstream: own.upstream, credential: own.credential, placeholder,
    ...(own.headers ? { headers: own.headers } : {}),
    ...(own.allow ? { allow: own.allow } : {}),
    ...(own.credentialHeader ? { credentialHeader: own.credentialHeader } : {}),
    ...(own.ca ? { ca: own.ca } : {}),
  }) : undefined;
  const connections = new Set<net.Socket>();
  const forward = net.createServer((client) => {
    const upstream = net.connect(socketPath);
    connections.add(client);
    client.on("close", () => connections.delete(client));
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  await new Promise<void>((resolve) => forward.listen(0, "127.0.0.1", resolve));
  const { port } = forward.address() as net.AddressInfo;
  return { relay: { url: `http://127.0.0.1:${port}`, placeholder }, close: async () => { forward.close(); for (const connection of connections) connection.destroy(); await relay?.close(); } };
}

export const hostAgentBackend: ExecutionBackend = {
  async agent(job) {
    await mkdir(job.directory, { recursive: true });
    const { relay, close: closeRelay } = await startRelay(job);
    const { argv, environment, files = [] } = await job.launch({ command: agentLaunchCommand(job.filesystem), commandEnvironment: {}, relay });
    const close = async () => { await closeRelay(); await Promise.all(files.map((file) => rm(file, { force: true }))); };
    return {
      close,
      start(input) {
        const started = startProcess({ argv, env: resolvePathEnvironment(environment) }, job.filesystem.workspace, input, job.stopDescendants === true);
        void started.exited.finally(close).catch(() => undefined);
        return started;
      },
    };
  },
  script: (job) => { throw new Error(`no script job runs on the host agent backend: ${job.confinement}`); },
};

/** A harness runner that starts its process on this host (see `hostAgentBackend`), unless the test names its own backend. */
export function onHost<Input extends { execution?: ExecutionBackend | undefined }, Result>(run: (input: Input) => Result): (input: Input) => Result {
  return (input) => run({ execution: hostAgentBackend, ...input });
}
