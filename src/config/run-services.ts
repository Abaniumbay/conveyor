import type { PodService } from "../isolation/pod-services";
import type { RunAccessLevels } from "./run-access";
import { memorySchema } from "./resources";
import { resolveStepServices } from "./services";
import type { ServiceConfig } from "./service-settings";

/** The repositories' declared services. */
interface ServiceLevels {
  repositories?: Record<string, { services?: Readonly<Record<string, ServiceConfig>> | undefined }> | undefined;
}

/**
 * The services a native script step or, without a step, an agent run starts: those its effective list names, as the
 * repository declares them. Throws for a name the repository does not declare.
 */
export function resolvePodServices(
  config: RunAccessLevels & ServiceLevels,
  at: { repositoryId: string; stageId?: string | undefined },
  step: Parameters<typeof resolveStepServices>[2],
): PodService[] {
  const declared = config.repositories?.[at.repositoryId]?.services ?? {};
  return resolveStepServices(config, at, step).map((name) => {
    const service = Object.hasOwn(declared, name) ? declared[name] : undefined;
    if (!service) throw new Error(`the service ${name} is not declared by repository ${at.repositoryId}`);
    const { memory, cpus } = service.resources ?? {};
    return {
      name,
      image: { reference: service.image.reference, pull: service.image.pull ?? "missing", ...(service.image.platform ? { platform: service.image.platform } : {}) },
      ports: [...service.ports],
      environment: { ...service.environment },
      readiness: { command: [...service.readiness.command], intervalMs: service.readiness.interval, timeoutMs: service.readiness.timeout },
      ...(memory !== undefined || cpus !== undefined ? { resources: { memory: memory === undefined ? undefined : memorySchema.parse(memory), cpus } } : {}),
      values: { ...service.values },
    };
  });
}
