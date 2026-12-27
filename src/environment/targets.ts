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
  /** The harness types an agent environment starts, one per kind of agent the pipeline names; empty for a script. */
  harnesses: string[];
  /** The first probe, for what does not depend on the harness (workers, image). */
  probe: EnvironmentProbe;
  /** One probe per harness (one for a script): the container of each is started like a run of that harness. */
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

export function environmentTargets(config: ConveyorConfig, timeoutMs = CHECK_TIME_LIMIT_MS): EnvironmentTarget[] {
  const targets: EnvironmentTarget[] = [];
  for (const [repositoryId, repository] of Object.entries(config.repositories ?? {})) {
    const requires = repository.requires ?? EMPTY;
    const at = { repositoryId };
    // Both environments resolve from the repository's effective settings (its image, resources and network policy).
    const make = (environment: EnvironmentKind, harnesses: readonly { type: string; writable: boolean; httpsHosts: readonly string[] }[], httpsHosts: readonly string[], image: NonNullable<ReturnType<typeof resolveStepImage>>): EnvironmentTarget => {
      const services = resolvePodServices(config, at, { settings: { services: requires.services } });
      const resources = resolveResources(config, at, undefined);
      const secrets = services.flatMap((service) => Object.values(service.values));
      const specOf = (harness: string | null, writable: boolean, hosts: readonly string[]) => {
        const egress = agentEgressFor(config, repositoryId, { resolvedHttpsHosts: hosts });
        return {
          key: environment === "agent" ? "agentcheck" : "scriptcheck", image, httpsHosts: egress ? [...egress.httpsHosts] : null,
          resources: { ...(resources.memory === undefined ? {} : { memory: resources.memory }), ...(resources.cpus === undefined ? {} : { cpus: resources.cpus }) },
          commands: Object.keys(requires.commands), hosts: [...requires.hosts], harness, ...(environment === "agent" ? { launch: "agent" as const, writable } : {}), services, timeoutMs, graceMs: GRACE_MS,
        };
      };
      const specs = environment === "agent" ? harnesses.map((one) => ({ harness: one.type, spec: specOf(one.type, one.writable, one.httpsHosts) })) : [{ harness: null, spec: specOf(null, false, httpsHosts) }];
      const fingerprint = createHash("sha256").update(JSON.stringify({ environment, requires, specs: specs.map((one) => ({ ...one, spec: { ...one.spec, timeoutMs: 0 } })) })).digest("hex");
      const probes = specs.map(({ harness, spec }): EnvironmentProbe => ({ repositoryId, environment, harness, spec }));
      return { repositoryId, environment, requires, fingerprint, harnesses: specs.flatMap((one) => (one.harness === null ? [] : [one.harness])), probe: probes[0]!, probes, secrets };
    };
    // Without an image no job runs in a container: there is nothing to check.
    const image = resolveStepImage(config, at, undefined);
    if (!image) continue;
    targets.push(make("script", [], resolveStepAccess(config, at, undefined).httpsHosts, image));
    const stages = config.pipelines?.[repository.pipeline ?? ""]?.stages ?? [];
    const byType = new Map<string, { type: string; writable: boolean; httpsHosts: string[] }>();
    for (const agentId of [...agentsOf(stages)].sort()) {
      const agent = config.agents?.[agentId];
      const runner = config.runners?.[agent?.runner ?? ""];
      if (!agent || !runner || !isHarnessRunner(runner)) continue;
      const writable = agent.workspaceAccess === "workspace-write" && runner.sandbox !== "read-only";
      const hosts = resolveRunAccess(config, { repositoryId, agentId }).httpsHosts;
      const known = byType.get(runner.type);
      if (known) { known.writable ||= writable; for (const host of hosts) if (!known.httpsHosts.includes(host)) known.httpsHosts.push(host); }
      else byType.set(runner.type, { type: runner.type, writable, httpsHosts: [...hosts] });
    }
    if (byType.size > 0) targets.push(make("agent", [...byType.values()].sort((a, b) => a.type.localeCompare(b.type)), [], image));
  }
  return targets;
}
