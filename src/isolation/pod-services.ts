// The services a run lists, started in the run's Podman pod. Each runs from its image with its own environment and
// resources, in the network the run's own container has, so the run reaches it on 127.0.0.1:<port>. The run's
// container starts only after every service's readiness check passed. Nothing is published and nothing is privileged.

import { writeFile } from "node:fs/promises";
import path from "node:path";

import { stringify } from "yaml";

import type { ImageSettings } from "../config/image-settings";
import { networkArguments, OWNER_LABEL, renderEnvironmentFile, runEngine, type ContainerNetwork } from "./container-launch";
import { prepareImage, hostPlatform, type ContainerEngine } from "./image-preparation";

/** A service a run starts, as the coordinator resolves it from the configuration: durations in milliseconds, memory in bytes. */
export interface PodService {
  name: string;
  image: ImageSettings;
  /** Container ports; the run reaches each on 127.0.0.1. */
  ports: number[];
  environment: Readonly<Record<string, string>>;
  readiness: { command: string[]; intervalMs: number; timeoutMs: number };
  resources?: { memory?: number | undefined; cpus?: number | undefined } | undefined;
  /** Variables the run gets in its own environment. */
  values: Readonly<Record<string, string>>;
}

/** The memory and CPUs the services of a run ask for together; absent for what none asks. */
export function servicesNeeds(services: readonly PodService[] | undefined): { memory?: number; cpus?: number } {
  const needs: { memory?: number; cpus?: number } = {};
  for (const { resources } of services ?? []) {
    if (resources?.memory !== undefined) needs.memory = (needs.memory ?? 0) + resources.memory;
    if (resources?.cpus !== undefined) needs.cpus = (needs.cpus ?? 0) + resources.cpus;
  }
  return needs;
}

/** The connection values of the services, by their declared names. */
export const serviceValues = (services: readonly PodService[] | undefined): Record<string, string> =>
  Object.assign({}, ...(services ?? []).map(({ values }) => values));

export interface PodServicesOptions {
  services: readonly PodService[];
  engine: ContainerEngine;
  executable: string;
  /** The environment the engine client runs with. */
  env: Record<string, string>;
  pod: string;
  owner?: string | undefined;
  /** The network of the run's own container; the services take the same one, so all of them share one loopback. */
  network: ContainerNetwork;
  /** Where the services' environment files are written; private to the run. */
  directory: string;
  /** Tells the services apart from those of another start of the same run. */
  suffix: string;
  /** Bounds each engine call that does not wait for a readiness check. */
  graceMs: number;
  /** Ends the wait for a readiness check when the run is interrupted. */
  signal?: AbortSignal | undefined;
}

const containerName = (suffix: string, name: string) => `conveyor-service-${suffix}-${name}`;

/** The engine's arguments that start a service detached, in the pod. The image's own entrypoint and command run. */
function serviceArgv(options: PodServicesOptions, service: PodService, environmentFile: string): string[] {
  const { resources } = service;
  return [
    "run", "--detach", "--name", containerName(options.suffix, service.name), "--pod", options.pod,
    ...(options.owner ? ["--label", `${OWNER_LABEL}=${options.owner}`] : []),
    "--security-opt", "no-new-privileges",
    ...(resources?.memory === undefined ? [] : ["--memory", `${resources.memory}b`, "--memory-swap", `${resources.memory}b`]),
    ...(resources?.cpus === undefined ? [] : ["--cpus", String(resources.cpus)]),
    // Preparation is the only pull.
    "--platform", hostPlatform(), "--pull", "never",
    ...networkArguments(options.network),
    "--env-file", environmentFile,
    service.image.reference,
  ];
}

/** Waits `ms`, or less when the run is interrupted. */
const pause = (ms: number, signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
  const timer = setTimeout(done, ms);
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve();
  }
  signal?.addEventListener("abort", done, { once: true });
});

/**
 * Starts every service in the pod and waits until each one's readiness check passed. Throws, naming the service, when an
 * image cannot be prepared, a container does not start or a check does not pass within its limit, and when the run is
 * interrupted meanwhile. The caller removes the pod, and with it every service, on any failure.
 */
export async function startPodServices(options: PodServicesOptions): Promise<void> {
  const { services, engine, executable, env, graceMs, signal } = options;
  const interrupted = () => new Error("the run was interrupted before the container started");
  for (const service of services) {
    try {
      await prepareImage({ engine, ...service.image });
    } catch (error) {
      throw new Error(`the service ${service.name} could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  for (const service of services) {
    if (signal?.aborted) throw interrupted();
    // The environment stays out of the engine's arguments, which any user of the host can read.
    const environmentFile = path.join(options.directory, `service-${service.name}-environment`);
    await writeFile(environmentFile, renderEnvironmentFile(service.environment), { mode: 0o600 });
    const started = await runEngine(executable, serviceArgv(options, service, environmentFile), env, graceMs);
    if (started.code !== 0) throw new Error(`the service ${service.name} could not start${started.timedOut ? ` within ${graceMs}ms` : ""}: ${started.stderr.trim() || `exit ${started.code}`}`);
  }
  for (const service of services) {
    const { command, intervalMs, timeoutMs } = service.readiness;
    // Each service has its own limit, counted from its own first check.
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) throw interrupted();
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`the service ${service.name} was not ready within ${timeoutMs}ms: its readiness check did not pass`);
      // What the check prints is not kept: it may hold the service's credentials.
      const checked = await runEngine(executable, ["exec", containerName(options.suffix, service.name), ...command], env, left, signal);
      if (signal?.aborted) throw interrupted();
      if (checked.code === 0) break;
      await pause(Math.min(intervalMs, Math.max(0, deadline - Date.now())), signal);
    }
  }
}

/** The names of a set of variables, sorted. */
const names = (...sets: readonly Readonly<Record<string, string>>[]) => [...new Set(sets.flatMap((set) => Object.keys(set)))].sort();

/**
 * The pod's setup as a compose-style file: the pod's name and, for the run's container and each service, its image, ports
 * and the names of its environment variables. No value is ever written.
 */
export function composeDocument(pod: { name: string; container: { image: string; environment: readonly string[] }; services: readonly PodService[] }): string {
  const entry = (image: string, ports: readonly number[], environment: readonly string[]) => ({
    image,
    ...(ports.length > 0 ? { ports: ports.map(String) } : {}),
    ...(environment.length > 0 ? { environment: [...environment] } : {}),
  });
  return stringify({
    name: pod.name,
    services: {
      run: entry(pod.container.image, [], pod.container.environment),
      ...Object.fromEntries(pod.services.map((service) => [service.name, entry(service.image.reference, service.ports, names(service.environment))])),
    },
  });
}

/** The names of the variables of the run's container: those the run configures and the services' connection values. */
export const environmentNames = (environment: Readonly<Record<string, string>>, services: readonly PodService[]): string[] => names(environment, serviceValues(services));
