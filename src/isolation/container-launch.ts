// The container launch of a native script step as data. A launch specification keeps each concern in its own
// field (mounts, network, environment, user), so a feature that extends the launch adds to the specification
// and never edits an argument list; `renderContainerArgv` is the one place that turns it into engine arguments.

import type { ContainerEngine } from "./image-preparation";

/** The fixed container path of the working folder; it is also the working directory. */
export const CONTAINER_WORKSPACE = "/workspace";

export interface ContainerMount {
  /** Absolute host path: a directory or an exact file. */
  source: string;
  /** Absolute container path. */
  target: string;
  readOnly: boolean;
}

/** The container's network. `none` is the default: a container never joins the host network. */
export type ContainerNetwork = { mode: "none" } | { mode: "named"; name: string };

export interface ContainerLaunchSpec {
  engine: ContainerEngine;
  /** The engine's OCI runtime (`--runtime`); absent leaves the engine's default. */
  ociRuntime?: string | undefined;
  /** The container's name: how it is stopped and removed. */
  name: string;
  image: string;
  /** The container working directory. */
  workdir: string;
  mounts: readonly ContainerMount[];
  network: ContainerNetwork;
  /** Exactly the variables the process starts with. */
  environment: Readonly<Record<string, string>>;
  /** The service user: the process never runs as root. */
  user: { uid: number; gid: number };
  /** The interpreter and its arguments, then the script's container path; resolved inside the image. */
  command: readonly string[];
}

function mountArgument(mount: ContainerMount): string {
  for (const part of [mount.source, mount.target]) {
    if (part.includes(":") || part.includes(",") || part.includes("\n")) throw new Error(`container mount path cannot contain ':' or ',': ${part}`);
  }
  return `${mount.source}:${mount.target}${mount.readOnly ? ":ro" : ""}`;
}

function networkArguments(network: ContainerNetwork): string[] {
  return ["--network", network.mode === "none" ? "none" : network.name];
}

/** The engine's arguments (without the executable) that start the container, stdin attached, removed on exit. */
export function renderContainerArgv(spec: ContainerLaunchSpec): string[] {
  const global = spec.engine === "podman" && spec.ociRuntime ? ["--runtime", spec.ociRuntime] : [];
  const runtime = spec.engine === "docker" && spec.ociRuntime ? ["--runtime", spec.ociRuntime] : [];
  // Rootless Podman maps the service uid to root in the container unless told to keep it; Docker takes the uid as given.
  const userns = spec.engine === "podman" ? ["--userns=keep-id"] : [];
  return [
    ...global,
    "run", "--rm", "--interactive", "--name", spec.name,
    ...runtime,
    ...userns, "--user", `${spec.user.uid}:${spec.user.gid}`,
    ...networkArguments(spec.network),
    "--workdir", spec.workdir,
    ...spec.mounts.flatMap((mount) => ["--volume", mountArgument(mount)]),
    ...Object.entries(spec.environment).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
    spec.image,
    ...spec.command,
  ];
}

/** The engine's arguments that force-remove a container by name, whether it still runs or not. */
export function removeContainerArgv(name: string): string[] {
  return ["rm", "--force", name];
}
