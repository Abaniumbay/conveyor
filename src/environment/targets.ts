// The environments a configuration asks Conveyor to check: per repository with a container image, the one its script steps run in and,
// where a pipeline stage names an agent whose runner is a harness, the one its agent runs use. What each is made of, as the run
// would resolve it, is hashed into a fingerprint: another configuration is another environment.

import { createHash } from "node:crypto";

import type { ConveyorConfig } from "../config/load";
import { resolveResources, resolveRunAccess, resolveStepAccess, resolveStepImage } from "../config/run-access";
import { resolvePodServices } from "../config/run-services";
import type { Requirements } from "../config/requirements";
import { isHarnessRunner } from "../config/schema";
import type { EnvironmentKind } from "../db/environment-checks";
import type { EnvironmentProbe } from "../execution/types";
import { agentEgressFor } from "../isolation/agent-egress";
import { CHECK_TIME_LIMIT_MS } from "./schedule";

export interface EnvironmentTarget {
  repositoryId: string;
  environment: EnvironmentKind;
  requires: Requirements;
  /** What the repository's run configuration for this environment hashes to. */
  fingerprint: string;
  /** The harness type an agent environment starts. */
  harness: string | null;
  probe: EnvironmentProbe;
  /** Values that must never appear in a result: the services' connection values. */
  secrets: string[];
}

const EMPTY: Requirements = { commands: {}, hosts: [], services: [], memory: undefined };
const GRACE_MS = 10_000;

/** The ids of the agents the stages of a pipeline name. */
function agentsOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) agentsOf(item, found);
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "agent" && typeof item === "string") found.add(item);
      else agentsOf(item, found);
    }
  }
  return found;
}

export function environmentTargets(config: ConveyorConfig, timeoutMs = CHECK_TIME_LIMIT_MS): EnvironmentTarget[] {
  const targets: EnvironmentTarget[] = [];
  for (const [repositoryId, repository] of Object.entries(config.repositories ?? {})) {
    const requires = repository.requires ?? EMPTY;
    // An environment is what its own jobs resolve: the script steps' image is the repository's, the agent's the one of the stage that runs it.
    const make = (environment: EnvironmentKind, harness: string | null, httpsHosts: readonly string[], at: { repositoryId: string; stageId?: string }, image: NonNullable<ReturnType<typeof resolveStepImage>>): EnvironmentTarget => {
      const services = resolvePodServices(config, at, { settings: { services: requires.services } });
      const resources = resolveResources(config, at, undefined);
      const secrets = services.flatMap((service) => Object.values(service.values));
      const egress = agentEgressFor(config, repositoryId, { resolvedHttpsHosts: httpsHosts });
      const spec = {
        key: environment === "agent" ? "agentcheck" : "scriptcheck", image, httpsHosts: egress ? [...egress.httpsHosts] : null,
        resources: { ...(resources.memory === undefined ? {} : { memory: resources.memory }), ...(resources.cpus === undefined ? {} : { cpus: resources.cpus }) },
        commands: Object.keys(requires.commands), hosts: [...requires.hosts], harness, ...(environment === "agent" ? { launch: "agent" as const } : {}), services, timeoutMs, graceMs: GRACE_MS,
      };
      const fingerprint = createHash("sha256").update(JSON.stringify({ environment, requires, spec: { ...spec, timeoutMs: 0 } })).digest("hex");
      return { repositoryId, environment, requires, fingerprint, harness, probe: { repositoryId, environment, harness, spec }, secrets };
    };
    // Without an image no job runs in a container: there is nothing to check.
    const scriptImage = resolveStepImage(config, { repositoryId }, undefined);
    if (scriptImage) targets.push(make("script", null, resolveStepAccess(config, { repositoryId }, undefined).httpsHosts, { repositoryId }, scriptImage));
    const stages = config.pipelines?.[repository.pipeline ?? ""]?.stages ?? [];
    const agents = [...agentsOf(stages)].sort();
    for (const agentId of agents) {
      const runner = config.runners?.[config.agents?.[agentId]?.runner ?? ""];
      if (!runner || !isHarnessRunner(runner)) continue;
      const stageId = stages.find((stage) => agentsOf(stage).has(agentId))?.id;
      const at = stageId === undefined ? { repositoryId } : { repositoryId, stageId };
      const agentImage = resolveStepImage(config, at, undefined);
      if (agentImage) targets.push(make("agent", runner.type, resolveRunAccess(config, { repositoryId, agentId }).httpsHosts, at, agentImage));
      break;
    }
  }
  return targets;
}
