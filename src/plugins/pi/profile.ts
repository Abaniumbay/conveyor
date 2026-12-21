import type { HarnessProfile } from "../../harness/types";
import { PI_AGENT_DIRECTORY } from "./agent-directory";
import { piControlPlaneHosts } from "./launch";
import { decidePiLogin, piUnroutableReason } from "./routing";
import { servicePiAgentDirectory } from "./agent-directory";
import { resolveFilesystemPath } from "../../core/paths";

/**
 * pi derives its sandbox from the agent's access, may run without a shell, cannot run confined
 * agents, and needs the network for a workspace-write agent. Conveyor's empty-root sandbox is its
 * only sandbox. Its login stays in its agent directory (the runner's `configDir`), copied privately
 * for each run, or stays with the credential relay on the coordinator when the run is on a worker, which is only
 * possible for a login the relay can serve. Under `agentEgress` the hosts its process reaches follow the runner's provider.
 */
export const piProfile: HarnessProfile = {
  name: "pi",
  // No provider-independent default: the runner's provider decides.
  controlPlaneHosts: [],
  controlPlaneHostsFor: (runner) => piControlPlaneHosts({ provider: "provider" in runner && typeof runner.provider === "string" ? runner.provider : undefined }),
  runVariables: [PI_AGENT_DIRECTORY],
  configDirectoryVariable: PI_AGENT_DIRECTORY,
  sandbox: "access",
  optionalShell: true,
  confinedAccess: false,
  workspaceWriteNeedsNetwork: true,
  agentEgress: true,
  remote: true,
  remoteObstaclesFor: ({ runner, model, variables }) => {
    const settings = runner as { provider?: string; configDir?: string; credentialVariables?: readonly string[] };
    const credentials = Object.fromEntries((settings.credentialVariables ?? []).flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]!]])));
    const env = settings.configDir ? { ...variables, [PI_AGENT_DIRECTORY]: settings.configDir } : { ...variables };
    const decision = decidePiLogin({ provider: settings.provider, model, serviceDirectory: resolveFilesystemPath(servicePiAgentDirectory(env)), variables: { ...variables, ...credentials } });
    return decision.routable ? [] : [piUnroutableReason(decision)];
  },
};
