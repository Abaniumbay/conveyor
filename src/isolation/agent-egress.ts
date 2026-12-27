import type { ConveyorConfig } from "../config/load";
import { mcpSocketPath } from "./mcp-socket";
import type { CredentialRelayPolicy, EgressInput } from "./run-network";

function listenPort(listen: string): number {
  return Number(listen.slice(listen.lastIndexOf(":") + 1));
}

/** The service's MCP endpoint as a sandbox's loopback sees it: the port the run's MCP server dials and the socket behind it. */
function loopbackMcp(config: ConveyorConfig): { port: number; socket: string } {
  return { port: listenPort(config.web.listen), socket: mcpSocketPath(config.settings.artifacts) };
}

/**
 * The network policy of an Operator run in a sandbox: the credential relay, no hosts, and the MCP route.
 * An Operator run belongs to no repository, so `agentEgress.allowLoopbackMcp` has no say over its route.
 */
export function operatorEgress(config: ConveyorConfig, runner: { controlPlaneHosts?: string[] | undefined }): EgressInput {
  return { httpsHosts: [], ...(runner.controlPlaneHosts ? { controlPlaneHosts: runner.controlPlaneHosts } : {}), mcp: loopbackMcp(config) };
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
      ...(runner.sandboxed ? { mcp: loopbackMcp(config) } : {}),
    };
  }
  return {
    httpsHosts: runner.resolvedHttpsHosts ?? egress.httpsHosts,
    controlPlaneHosts: runner.controlPlaneHosts,
    ...(runner.relay ? { relay: runner.relay } : {}),
    ...(egress.allowLoopbackMcp
      ? { mcp: loopbackMcp(config) }
      : {}),
  };
}
