// The host paths a containerized script step is granted (#854): `writableRoots` read-write, `toolchainPaths`
// and `readableFiles` read-only, each at its own path inside the container. They pass the guards of
// `scriptGrantGuards`.

import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { CONTAINER_WORKSPACE, type ContainerMount } from "./container-launch";
import { checkToolchainPath, overlaps } from "./toolchain-paths";

const RESERVED = ["/tmp", "/usr", "/dev", "/proc"];

/** The guards every access grant of a script passes, refused with the same messages whatever the script's working folder. */
export function scriptGrantGuards(input: { protectedLocations?: readonly string[] | undefined; configurationFolders?: readonly string[] | undefined }) {
  const locations = [...new Set((input.protectedLocations ?? []).map((location) => resolveFilesystemPath(location)))];
  const configuration = [...new Set((input.configurationFolders ?? []).map((location) => resolveFilesystemPath(location)))];
  const isDirectory = (real: string) => existsSync(real) && statSync(real).isDirectory();
  const via = (real: string, declared: string) => (real === path.resolve(declared) ? "" : ` (resolves to ${real})`);

  const reserve = (label: string, declared: string, real: string, writable: boolean) => {
    const conflict = real === "/" || RESERVED.includes(real) || (writable && real.startsWith("/usr/"));
    if (conflict) throw new Error(`script ${label} "${declared}"${via(real, declared)} would replace a fixed mount of the sandbox`);
  };
  /** The canonical source of an access grant, refused when it would expose a protected location. */
  const guard = (label: string, declared: string, writable = false): string => {
    const real = resolveFilesystemPath(declared);
    reserve(label, declared, real, writable);
    const clash = locations.find((location) => overlaps(real, location));
    if (clash) throw new Error(`script ${label} "${declared}"${via(real, declared)} would expose the protected service location ${clash}`);
    return real;
  };
  /** A directory mount also may not reach the configuration documents beside an exact script or asset. */
  const directory = (label: string, declared: string, writable = false): string => {
    const real = guard(label, declared, writable);
    const folder = isDirectory(real) ? configuration.find((location) => overlaps(real, location)) : undefined;
    if (folder) throw new Error(`script ${label} "${declared}"${via(real, declared)} would expose the configuration folder ${folder}`);
    return real;
  };

  const file = (label: string, declared: string): string => {
    if (!path.isAbsolute(declared)) throw new Error(`script ${label} must be an absolute path resolved by the caller: ${declared}`);
    const real = guard(label, declared);
    if (!existsSync(real)) throw new Error(`script ${label} does not exist: ${declared}`);
    if (!statSync(real).isFile()) throw new Error(`script ${label} is not a regular file: ${declared}`);
    return real;
  };
  return { locations, configuration, isDirectory, reserve, guard, directory, file };
}

export interface ContainerGrants {
  /** The working folder, canonical. */
  folder: string;
  writableRoots: readonly string[];
  toolchainPaths: readonly string[];
  /** Absolute declared files. */
  readableFiles: readonly string[];
  protectedLocations: readonly string[];
  configurationFolders: readonly string[];
}

/** The bind mounts of the declared grants. Throws the setup failure for a grant it refuses. */
export function containerGrantMounts(grants: ContainerGrants): ContainerMount[] {
  const { folder } = grants;
  const { directory, file } = scriptGrantGuards(grants);
  const mounts = new Map<string, ContainerMount>();
  const add = (source: string, target: string, readOnly: boolean) => {
    if (!mounts.has(target)) mounts.set(target, { source, target, readOnly });
  };

  const files = grants.readableFiles.map((declared) => file("declared file", declared));
  // The working folder is already mounted; a root that does not exist is skipped.
  const writable = grants.writableRoots
    .filter((declared) => existsSync(declared))
    .map((declared) => (resolveFilesystemPath(declared) === folder ? undefined : directory("writable root", declared, true)))
    .filter((real): real is string => real !== undefined);
  // The run's own material: the working folder and the writable roots (home and scratch lie under protected state).
  const toolchain = grants.toolchainPaths.map((declared) => {
    directory("toolchain path", declared);
    return checkToolchainPath(declared, [folder, ...writable]);
  });

  for (const real of writable) add(real, real, false);
  for (const real of toolchain) add(real, real, true);
  for (const real of files) {
    // Inside the working folder a file is read-only at its /workspace path, where the script sees it.
    add(real, real.startsWith(`${folder}/`) ? path.posix.join(CONTAINER_WORKSPACE, real.slice(folder.length + 1)) : real, true);
  }
  return [...mounts.values()];
}
