// The environments a configuration asks Conveyor to check: per repository with a container image, the one its script steps run in and,
// where a pipeline stage names an agent whose runner is a harness, the one its agent runs use. What each is made of, as the run
// would resolve it, is hashed into a fingerprint: another configuration is another environment.

import { createHash } from "node:crypto";

import type { ConveyorConfig } from "../config/load";
import { resolveAgentImage, resolveResources, resolveRunAccess, resolveStepAccess, resolveStepImage } from "../config/run-access";
import { resolvePodServices } from "../config/run-services";
import type { Requirements } from "../config/requirements";
import { isHarnessRunner } from "../config/schema";
import type { EnvironmentKind } from "../db/environment-checks";
import type { EnvironmentProbe } from "../execution/types";
import { agentEgressFor } from "../isolation/agent-egress";
import { pipelineStages, stageWithRole } from "../config/stage-roles";
import { CHECK_TIME_LIMIT_MS } from "./schedule";

export interface EnvironmentTarget {
  repositoryId: string;
  environment: EnvironmentKind;
  requires: Requirements;
  /** What the repository's run configuration for this environment hashes to. */
  fingerprint: string;
  /** The harness types an agent environment starts, one per kind of agent the pipeline names; empty for a script. */
  harnesses: string[];
  /** The first probe, for what does not depend on the harness (workers, image). */
  probe: EnvironmentProbe;
  /** One probe per kind of agent job (a harness with one workspace access and network policy; one for a script): the container of each is started like such a run. */
  probes: EnvironmentProbe[];
  /** Values that must never appear in a result: the services' connection values. */
  secrets: string[];
}

const EMPTY: Requirements = { commands: {}, hosts: [], services: [], memory: undefined };
const GRACE_MS = 10_000;

/** The ids of the agents the stages of a pipeline name, through `agent` and the ordered `agents` of an `agent.run`. */
function agentsOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) agentsOf(item, found);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "agent" && typeof item === "string") found.add(item);
      else if (key === "agents" && Array.isArray(item) && item.every((entry) => typeof entry === "string")) for (const entry of item) found.add(entry as string);
      else agentsOf(item, found);
    }
  }
  return found;
}

/** One kind of agent job an agent environment stands for. */
interface AgentKind { type: string; writable: boolean; httpsHosts: string[] }
type Image = NonNullable<ReturnType<typeof resolveStepImage>>;

/** The kinds of agent job the pipeline of a repository names: each agent's harness, whether its run may write the workspace, and its network policy. */
function agentKinds(config: ConveyorConfig, repositoryId: string, stages: unknown): AgentKind[] {
  const kinds = new Map<string, AgentKind>();
  for (const agentId of [...agentsOf(stages)].sort()) {
    const agent = config.agents?.[agentId];
    const runner = config.runners?.[agent?.runner ?? ""];
    if (!agent || !runner || !isHarnessRunner(runner)) continue;
    const writable = agent.workspaceAccess === "workspace-write" && runner.sandbox !== "read-only";
    const httpsHosts = [...resolveRunAccess(config, { repositoryId, agentId }).httpsHosts].sort();
    kinds.set(JSON.stringify([runner.type, writable, httpsHosts]), { type: runner.type, writable, httpsHosts });
  }
  return [...kinds.values()].sort((a, b) => a.type.localeCompare(b.type) || Number(a.writable) - Number(b.writable));
}

/** The spec of one probe: the job's container as its run would start it. */
function specOf(config: ConveyorConfig, repositoryId: string, environment: EnvironmentKind, image: Image, job: { kind: AgentKind | null; httpsHosts: readonly string[]; timeoutMs: number }): EnvironmentProbe["spec"] {
  const { kind, httpsHosts, timeoutMs } = job;
  const requires = config.repositories?.[repositoryId]?.requires ?? EMPTY;
  const services = resolvePodServices(config, { repositoryId }, { settings: { services: requires.services } });
  const resources = resolveResources(config, { repositoryId }, undefined);
  const egress = agentEgressFor(config, repositoryId, { resolvedHttpsHosts: httpsHosts });
  return {
    key: environment === "agent" ? "agentcheck" : "scriptcheck", image, httpsHosts: egress ? [...egress.httpsHosts] : null,
    resources: { ...(resources.memory === undefined ? {} : { memory: resources.memory }), ...(resources.cpus === undefined ? {} : { cpus: resources.cpus }) },
    commands: Object.keys(requires.commands), hosts: [...requires.hosts], harness: kind?.type ?? null, ...(kind ? { launch: "agent" as const, writable: kind.writable } : {}), services, timeoutMs, graceMs: GRACE_MS,
  };
}

function targetOf(config: ConveyorConfig, repositoryId: string, environment: EnvironmentKind, image: Image, kinds: readonly (AgentKind | null)[], timeoutMs: number): EnvironmentTarget {
  const requires = config.repositories?.[repositoryId]?.requires ?? EMPTY;
  const specs = kinds.map((kind) => ({ harness: kind?.type ?? null, spec: specOf(config, repositoryId, environment, image, { kind, httpsHosts: kind ? kind.httpsHosts : resolveStepAccess(config, { repositoryId }, undefined).httpsHosts, timeoutMs }) }));
  const fingerprint = createHash("sha256").update(JSON.stringify({ environment, requires, specs: specs.map((one) => ({ ...one, spec: { ...one.spec, timeoutMs: 0 } })) })).digest("hex");
  const probes = specs.map(({ harness, spec }): EnvironmentProbe => ({ repositoryId, environment, harness, spec }));
  const secrets = (specs[0]?.spec.services ?? []).flatMap((service) => Object.values(service.values ?? {}));
  return { repositoryId, environment, requires, fingerprint, harnesses: [...new Set(specs.flatMap((one) => (one.harness === null ? [] : [one.harness])))], probe: probes[0]!, probes, secrets };
}

export function environmentTargets(config: ConveyorConfig, timeoutMs = CHECK_TIME_LIMIT_MS): EnvironmentTarget[] {
  const targets: EnvironmentTarget[] = [];
  for (const [repositoryId, repository] of Object.entries(config.repositories ?? {})) {
    const at = { repositoryId };
    // Scripts and agent runs each take their image from the repository's own settings; without one no job runs in a container.
    const scriptImage = resolveStepImage(config, at, undefined);
    if (scriptImage) targets.push(targetOf(config, repositoryId, "script", scriptImage, [null], timeoutMs));
    const agentImage = resolveAgentImage(config, at);
    const kinds = agentKinds(config, repositoryId, config.pipelines?.[repository.pipeline ?? ""]?.stages ?? []);
    if (agentImage && kinds.length > 0) targets.push(targetOf(config, repositoryId, "agent", agentImage, kinds, timeoutMs));
  }
  return targets;
}

/**
 * One probe per kind of agent job of the implementation stage, asking for exactly these commands and hosts: the agent image, and each
 * implementation agent's own harness and network policy. Empty when the repository has no agent image or the stage runs no harness.
 */
export function needsProbes(config: ConveyorConfig, repositoryId: string, needs: { commands: readonly string[]; hosts: readonly string[] }, timeoutMs = CHECK_TIME_LIMIT_MS): EnvironmentProbe[] {
  const image = resolveAgentImage(config, { repositoryId });
  const stage = stageWithRole(pipelineStages(config, repositoryId), "implementation");
  if (!image || !stage) return [];
  return agentKinds(config, repositoryId, stage).map((kind) => {
    const spec = specOf(config, repositoryId, "agent", image, { kind, httpsHosts: kind.httpsHosts, timeoutMs });
    return { repositoryId, environment: "agent", harness: kind.type, spec: { ...spec, commands: [...needs.commands], hosts: [...needs.hosts] } };
  });
}
