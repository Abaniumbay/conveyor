// Where an agent run starts: in a container on a worker.

import { createHash } from "node:crypto";

import { resolveMcpServers } from "../config/mcp-servers";
import { resolvePodServices } from "../config/run-services";
import { remoteAgentObstacles, resolveResources, resolveRunAccess, resolveStepImage } from "../config/run-access";
import type { HarnessProfile } from "../harness/types";
import { containerStateLocations, ContainerSetupError, programPath, type AgentContainer } from "../isolation/agent-container";
import { INTERNAL } from "../self";
import type { TaskDeps } from "./deps";

/** The job of one step of an item: every attempt has the same, so a worker never runs two of them at once. */
export const remoteJobId = (repositoryId: string, itemId: string, stageId: string, stepId: string): string =>
  createHash("sha256").update([repositoryId, itemId, stageId, stepId].join("\0")).digest("hex").slice(0, 32);

export interface AgentPlace {
  stageId: string;
  stepId: string;
  agentId: string;
  branch: string;
  /** The type of the agent's runner and how its harness is run. */
  harness: { type: string; profile: HarnessProfile };
}

/**
 * The container the run's harness starts in, on a worker. Throws a `ContainerSetupError` when the run cannot be on a worker,
 * with no effective image among the reasons, and a `NoWorkerError` when it has to wait for a worker.
 */
export function agentContainer(deps: Pick<TaskDeps, "config" | "repository" | "issueId" | "signal" | "execution">, place: AgentPlace): AgentContainer {
  const { config, repository, issueId, signal, execution } = deps;
  const at = { repositoryId: repository.id, stageId: place.stageId };
  const image = resolveStepImage(config, at, undefined);
  const servers = resolveMcpServers(config, { ...at, agentId: place.agentId });
  const obstacles = remoteAgentObstacles(config, { ...at, agentId: place.agentId }, place.harness.profile, servers);
  if (obstacles.length > 0 || !image) throw new ContainerSetupError(`the agent ${place.agentId} cannot run on a worker: ${obstacles.join("; ")}`);
  const remote: AgentContainer = {
    image, graceMs: config.settings.interruptGraceMs ?? 10_000, signal,
    stateLocations: containerStateLocations({ ...config, root: config.root }), resources: resolveResources(config, at, undefined),
    engine: "podman",
    remote: {
      job: remoteJobId(repository.id, issueId, place.stageId, place.stepId), repositoryId: repository.id, itemId: issueId, stageId: place.stageId, stepId: place.stepId,
      branch: place.branch, baseBranch: repository.baseBranch, harness: place.harness.type,
      emptyFolders: config.agents[place.agentId]?.workspaceAccess === "workspace-write" ? resolveRunAccess(config, { ...at, agentId: place.agentId }).writableRoots : [],
      programs: Object.fromEntries(Object.entries(servers).map(([name, { command }]) => [name, command])),
      services: resolvePodServices(config, at, undefined), artifacts: config.settings.artifacts,
    },
  };
  execution?.assertWorker?.(remote);
  return remote;
}

/** The servers of a run on a worker, started by the programs the worker puts in its container. */
export const workerMcpServers = <T extends { command: string }>(servers: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, { ...server, command: programPath(name) }]));

/** Conveyor's own MCP server as such a run starts it. */
export const workerMcpCommand = (local: { command: string; args: string[] }): { command: string; args: string[] } =>
  ({ command: programPath("conveyor"), args: local.args.slice(local.args.indexOf(INTERNAL.mcp)) });
