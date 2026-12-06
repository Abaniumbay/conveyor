import { isHarnessRunner, isNativeStage, type ConveyorConfigData, type McpServerFields, type McpServers } from "./schema";

type McpLevels = Pick<ConveyorConfigData, "settings" | "repositories" | "pipelines" | "runners" | "agents">;

/** The MCP server a run starts, as the harness gets it once `{workspace}` is replaced. */
export interface ResolvedMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutSec?: number;
  enabledTools?: string[];
  /** Patterns for files the server writes in the worktree; absent when none. */
  gitExclude?: string[];
}

/** One level's `mcpServers` and where it is written in the configuration. */
interface McpLayer {
  servers: McpServers;
  path: string[];
}

type At = { repositoryId?: string | undefined; stageId?: string | undefined; agentId: string };

/** The levels of a run, most general first: root, repository, stage, harness, agent. */
function mcpLayers(config: McpLevels, at: At): McpLayer[] {
  const layers: McpLayer[] = [{ servers: config.settings?.mcpServers ?? {}, path: ["settings", "mcpServers"] }];
  const repository = at.repositoryId === undefined ? undefined : config.repositories?.[at.repositoryId];
  if (repository) {
    layers.push({ servers: repository.settings?.mcpServers ?? {}, path: ["repositories", at.repositoryId!, "settings", "mcpServers"] });
    const pipelineId = repository.pipeline ?? "";
    const stages = config.pipelines?.[pipelineId]?.stages ?? [];
    const index = at.stageId === undefined ? -1 : stages.findIndex((candidate) => candidate.id === at.stageId);
    const stage = stages[index];
    if (stage && isNativeStage(stage)) layers.push({ servers: stage.settings?.mcpServers ?? {}, path: ["pipelines", pipelineId, "stages", String(index), "settings", "mcpServers"] });
  }
  const agent = config.agents?.[at.agentId];
  const runnerId = agent?.runner;
  const runner = runnerId === undefined ? undefined : config.runners?.[runnerId];
  if (runner && isHarnessRunner(runner)) layers.push({ servers: runner.mcpServers ?? {}, path: ["runners", runnerId!, "settings", "mcpServers"] });
  if (agent) layers.push({ servers: agent.mcpServers ?? {}, path: ["agents", at.agentId, "settings", "mcpServers"] });
  return layers;
}

/**
 * Applies the levels in order: the last level naming a server wins, field by field, and `false`
 * removes the server with everything the levels above set. A level that sets fields of a server no
 * level above defines leaves it without a `command`: it is not started, and it is reported.
 */
function mergeMcpLayers(layers: readonly McpLayer[]): { servers: Record<string, ResolvedMcpServer>; orphans: Array<{ server: string; path: string[] }> } {
  const merged = new Map<string, { fields: McpServerFields; from: string[] }>();
  for (const layer of layers) {
    for (const [name, entry] of Object.entries(layer.servers)) {
      if (entry === false) {
        merged.delete(name);
        continue;
      }
      const above = merged.get(name);
      merged.set(name, { fields: { ...above?.fields, ...entry }, from: above?.from ?? layer.path });
    }
  }
  const servers: Record<string, ResolvedMcpServer> = {};
  const orphans: Array<{ server: string; path: string[] }> = [];
  for (const [name, { fields, from }] of merged) {
    if (fields.command === undefined) {
      orphans.push({ server: name, path: [...from, name] });
      continue;
    }
    const { command, args, env, startupTimeoutSec, enabledTools, gitExclude } = fields;
    servers[name] = {
      command,
      args: args ?? [],
      env: env ?? {},
      ...(startupTimeoutSec !== undefined ? { startupTimeoutSec } : {}),
      ...(enabledTools ? { enabledTools } : {}),
      ...(gitExclude && gitExclude.length > 0 ? { gitExclude } : {}),
    };
  }
  return { servers, orphans };
}

/** The MCP servers a run of the agent starts, by name: its root, repository, stage, harness and agent levels resolved. */
export function resolveMcpServers(config: McpLevels, at: At): Record<string, ResolvedMcpServer> {
  return mergeMcpLayers(mcpLayers(config, at)).servers;
}

/**
 * The servers a level leaves without a `command` in a run that can exist: every agent in every
 * repository and stage (the root alone when there is no repository), once per level and server.
 */
export function mcpServerErrors(config: McpLevels): Array<{ path: string[]; message: string }> {
  const found = new Map<string, { path: string[]; message: string }>();
  const repositories = Object.entries(config.repositories ?? {});
  const places: Array<{ repositoryId?: string; stageId?: string }> = repositories.length === 0 ? [{}] : repositories.flatMap(([repositoryId, repository]) => [
    { repositoryId },
    ...(config.pipelines?.[repository.pipeline ?? ""]?.stages ?? []).map((stage) => ({ repositoryId, stageId: stage.id })),
  ]);
  const root = mcpLayers(config, { agentId: "" })[0]!;
  for (const { server, path } of mergeMcpLayers([root]).orphans) found.set(path.join("."), { path, message: `: server ${server} has no command: set its command` });
  for (const agentId of Object.keys(config.agents ?? {})) {
    for (const place of places) {
      for (const { server, path } of mergeMcpLayers(mcpLayers(config, { ...place, agentId })).orphans) {
        found.set(path.join("."), { path, message: `: server ${server} has no command: no level above defines it, so this level must set its command` });
      }
    }
  }
  return [...found.values()];
}
