import { writeFile } from "node:fs/promises";
import path from "node:path";

import { containerHarnessCommand, type AgentContainer } from "../../isolation/agent-container";
import { startRunNetwork, withBridgeSockets, type AgentNetworkPolicy, type EgressInput, type RunNetwork } from "../../isolation/run-network";
import type { CodexRoute } from "./routing";
import { agentFilesystemCommand, agentLaunchCommand, privateTmpCommand, PROXY_VARIABLES, verifyAgentWrapper, type AgentFilesystemOptions } from "../../isolation/sandbox";

/** Hosts Codex itself needs for its model backend and authentication. */
export const CODEX_CONTROL_PLANE_HOSTS: readonly string[] = ["chatgpt.com", "api.openai.com", "auth.openai.com"];

/**
 * The file that marks a standalone Codex release: its installer keeps one release per directory
 * (`~/.codex/packages/standalone/releases/<version>/`) and Codex finds its `bin/codex-code-mode-host`
 * helper and `codex-resources/` relative to its own resolved path, so that root is mounted read-only.
 */
export const CODEX_RELEASE_MANIFEST = "codex-package.json";

/** The model provider a routed run uses: Codex's own `openai` provider, pointed at the relay. */
export const CODEX_RELAY_PROVIDER = "conveyor_relay";

/**
 * `-c` overrides that send a routed run's model traffic to the credential relay at `url`. They
 * declare a provider like Codex's built-in `openai` one (same wire API, same ChatGPT or API-key
 * login, here the run's placeholder) with one difference: no WebSocket. Codex opens the Responses
 * API over a WebSocket by default and, for a ChatGPT login, does not fall back to HTTP when the
 * upgrade is refused; the relay is not a proxy and refuses every upgrade, so with `openai_base_url`
 * alone every routed run failed before its first turn.
 */
export function relayProviderArguments(url: string): string[] {
  const provider = `{name="Conveyor credential relay",base_url=${JSON.stringify(url)},wire_api="responses",requires_openai_auth=true,supports_websockets=false}`;
  return ["-c", `model_provider=${JSON.stringify(CODEX_RELAY_PROVIDER)}`, "-c", `model_providers.${CODEX_RELAY_PROVIDER}=${provider}`];
}

/** The `-c` override that keeps these variables out of every command Codex runs. */
function shellExclusionArguments(excluded: readonly string[]): string[] {
  return ["-c", `shell_environment_policy.exclude=[${[...new Set(excluded)].map((name) => JSON.stringify(name)).join(",")}]`];
}

/**
 * `-c` overrides that keep the control-plane proxy, the private Codex home and the run's
 * `programVariables` (the harness level's environment) out of commands the harness runs.
 */
export function shellPolicyArguments(dataEnv: Record<string, string>, programVariables: readonly string[] = []): string[] {
  const set = Object.entries(dataEnv).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
  return [
    ...shellExclusionArguments([...PROXY_VARIABLES, "CODEX_HOME", ...programVariables]),
    "-c",
    `shell_environment_policy.set={${set.join(",")}}`,
    "-c",
    "sandbox_workspace_write.network_access=true",
  ];
}

/**
 * The argv/env to spawn Codex with its confined filesystem. Egress additionally wraps the command
 * in the network sandbox, and its `network` must be closed when the run ends.
 */
export async function codexLaunch(options: {
  command: string;
  environment: Record<string, string>;
  artifactsDirectory: string;
  egress: EgressInput | undefined;
  /** Full-access Codex must still receive a private /tmp when it has no egress sandbox. */
  privateTmp?: boolean;
  /** Required narrow filesystem for every normal Codex launch. */
  filesystem: AgentFilesystemOptions;
  /** Variables for Codex itself that its commands must not inherit (the harness level's environment). */
  programVariables?: readonly string[] | undefined;
  /** How the run authenticates; a routed one is pointed at the credential relay and holds a placeholder. */
  route?: CodexRoute | undefined;
  buildArguments: (extra: string[]) => string[];
  /** Set: Codex starts in this container, never in Bubblewrap; the run always has a network. */
  container?: AgentContainer | undefined;
}): Promise<{ argv: string[]; env: Record<string, string>; network: RunNetwork | null }> {
  const confined: AgentFilesystemOptions = { ...options.filesystem, releaseManifest: CODEX_RELEASE_MANIFEST };
  // A container's network is the run network's holder: without a policy it only has empty allowlists.
  const requested = options.egress ?? (options.container ? { httpsHosts: [] } : undefined);
  if (!requested) {
    const exclusion = shellExclusionArguments(["CODEX_HOME", ...(options.programVariables ?? [])]);
    const plain = { argv: [options.command, ...options.buildArguments(exclusion)], env: options.environment };
    const launch = options.privateTmp ? privateTmpCommand(plain) : agentFilesystemCommand(confined, plain.argv);
    if (!options.privateTmp) verifyAgentWrapper(launch, agentLaunchCommand(confined));
    return { argv: launch.argv, env: launch.env, network: null };
  }
  const route = options.route?.routed ? options.route : undefined;
  const { relay: _callerRelay, ...egress } = requested;
  const policy: AgentNetworkPolicy = {
    ...egress,
    controlPlaneHosts: requested.controlPlaneHosts ?? CODEX_CONTROL_PLANE_HOSTS,
    ...(route ? { relay: route.policy } : {}),
  };
  const network = await startRunNetwork({ directory: path.join(options.artifactsDirectory, "net"), policy, container: options.container, filesystem: confined });
  const filesystem = withBridgeSockets(confined, policy);
  let command: string;
  try {
    command = options.container ? containerHarnessCommand(confined) : agentLaunchCommand(confined);
  } catch (error) {
    await network.close().catch(() => undefined);
    throw error;
  }
  let environment = options.environment;
  let routing: string[] = [];
  let hidden: readonly string[] = options.programVariables ?? [];
  try {
    if (route && network.relay) {
      const { url, placeholder } = network.relay;
      environment = { ...environment, ...Object.fromEntries(route.placeholderVariables.map((name) => [name, placeholder])) };
      if (route.sandboxRecord) await writeFile(path.join(environment.CODEX_HOME!, "auth.json"), route.sandboxRecord(placeholder), { mode: 0o600 });
      routing = relayProviderArguments(url);
      hidden = [...hidden, ...route.placeholderVariables, "CONVEYOR_RELAY_URL", "CONVEYOR_RELAY_PLACEHOLDER"];
    }
  } catch (error) {
    await network.close().catch(() => undefined);
    throw error;
  }
  try {
    // Planning the mounts and writing the environment can fail (a harness in protected state): the network is closed then too.
    const sandboxed = network.wrap(environment, (dataEnv) => [command, ...options.buildArguments([...shellPolicyArguments(dataEnv, hidden), ...routing])], filesystem);
    if (!options.container) verifyAgentWrapper(sandboxed, command);
    return { argv: sandboxed.argv, env: sandboxed.env, network };
  } catch (error) {
    await network.close().catch(() => undefined);
    throw error;
  }
}
