// The container of a run that starts on the coordinator itself: an Operator or stop-explanation run, a legacy agent
// stage or verifier check, a function gate, the base tests of a change. The engine is the root `settings.containerRuntime`,
// the image the effective one of the run. A run that has neither is refused here, before anything starts: nothing falls
// back to Bubblewrap or to the host.

import type { ConveyorConfig } from "../config/load";
import { resolveAgentImage, resolveResources } from "../config/run-access";
import type { ImageSettings } from "../config/image-settings";
import { containerStateLocations, ContainerSetupError, type AgentContainer } from "./agent-container";

/** Where a run belongs: an Operator run belongs to no repository and no stage. */
export interface CoordinatorRunPlace {
  repositoryId?: string | undefined;
  stageId?: string | undefined;
}

/** The engine and image a run on the coordinator starts in, or the setup failure that names what the configuration lacks. */
export function coordinatorEngine(config: ConveyorConfig, place: CoordinatorRunPlace, label: string): { engine: NonNullable<ConveyorConfig["settings"]["containerRuntime"]>; image: ImageSettings } {
  const engine = config.settings.containerRuntime;
  if (!engine) throw new ContainerSetupError(`${label} starts in a container on the coordinator, but settings.containerRuntime is not set: set it (engine docker or podman) in the root settings`);
  const image = resolveAgentImage(config, place);
  if (!image) throw new ContainerSetupError(`${label} starts in a container on the coordinator, but no image applies to it: set settings.image${place.repositoryId === undefined ? " in the root settings" : ""}`);
  return { engine, image };
}

/**
 * The container an agent harness of the coordinator starts in. `mcpContext` is the run's scoped MCP context file, which
 * the container gets read-only. Throws a {@link ContainerSetupError} when the run has no runtime or image.
 */
export function coordinatorContainer(config: ConveyorConfig, place: CoordinatorRunPlace, options: { label: string; signal?: AbortSignal | undefined; mcpContext?: string | undefined }): AgentContainer {
  const { engine, image } = coordinatorEngine(config, place, options.label);
  return {
    engine: engine.engine,
    ...(engine.ociRuntime === undefined ? {} : { ociRuntime: engine.ociRuntime }),
    image,
    graceMs: config.settings.interruptGraceMs ?? 10_000,
    stateLocations: containerStateLocations({ ...config, root: config.root }),
    resources: resolveResources(config, place, undefined),
    signal: options.signal,
    mcpContext: options.mcpContext,
  };
}

/** The scoped MCP context file a Conveyor MCP server command names (`--context <file>`), if it has one. */
export function mcpContextFile(args: readonly string[]): string | undefined {
  const index = args.indexOf("--context");
  return index >= 0 ? args[index + 1] : undefined;
}
