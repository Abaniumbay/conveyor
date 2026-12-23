import type { ConveyorConfig } from "../config/load";
import { mcpSocketPath } from "./mcp-socket";
import type { CredentialRelayPolicy, EgressInput } from "./run-network";

function listenPort(listen: string): number {
  return Number(listen.slice(listen.lastIndexOf(":") + 1));
}

/**
 * The network policy for an agent run, or undefined when the repository declares no `agentEgress`
 * block (legacy behaviour: sanitized environment only, no sandbox). A run that asks for a credential
 * relay is always sandboxed: without an `agentEgress` block it gets the relay and empty host allowlists.
 */
export function agentEgressFor(
  config: ConveyorConfig,
  repositoryId: string,
  runner: { controlPlaneHosts?: string[] | undefined; /** The run's resolved hosts; absent: the repository's own. */ resolvedHttpsHosts?: readonly string[] | undefined; relay?: CredentialRelayPolicy | undefined; sandboxed?: boolean | undefined },
): EgressInput | undefined {
  const egress = config.repositories?.[repositoryId]?.agentEgress;
  if (!egress) {
    if (!runner.relay && !runner.sandboxed) return undefined;
    // The sandbox's loopback keeps the MCP route the unsandboxed run had.
    return {
      httpsHosts: [],
      controlPlaneHosts: runner.controlPlaneHosts,
      ...(runner.relay ? { relay: runner.relay } : {}),
      ...(runner.sandboxed ? { mcp: { port: listenPort(config.web.listen), socket: mcpSocketPath(config.settings.artifacts) } } : {}),
    };
  }
  return {
    httpsHosts: runner.resolvedHttpsHosts ?? egress.httpsHosts,
    controlPlaneHosts: runner.controlPlaneHosts,
    ...(runner.relay ? { relay: runner.relay } : {}),
    ...(egress.allowLoopbackMcp
      ? { mcp: { port: listenPort(config.web.listen), socket: mcpSocketPath(config.settings.artifacts) } }
      : {}),
  };
}
