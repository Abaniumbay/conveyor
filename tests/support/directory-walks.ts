// Observes whether code walks directories: a `du` shim first on PATH, spies on Bun.spawn and on the
// directory listing functions of node:fs and node:fs/promises. Every call still reaches the real one.

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spyOn } from "bun:test";

export interface DirectoryWalks {
  /** One line per run of the shimmed `du`. */
  duRuns(): Promise<string[]>;
  /** The program (argv[0]) of every Bun.spawn. */
  spawned: string[];
  /** Every path handed to a directory listing function. */
  listed: string[];
  restore(): Promise<void>;
}

export async function observeDirectoryWalks(options: { duScript?: string } = {}): Promise<DirectoryWalks> {
  const shim = await mkdtemp(path.join(tmpdir(), "conveyor-du-shim-"));
  const marker = path.join(shim, "marker");
  await writeFile(path.join(shim, "du"), `#!/bin/sh\necho "$@" >> '${marker}'\n${options.duScript ?? "echo '0\t'\"$2\""}\n`);
  await chmod(path.join(shim, "du"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${shim}:${originalPath ?? ""}`;
  const spawned: string[] = [];
  const listed: string[] = [];
  const realSpawn = Bun.spawn;
  const spies = [
    spyOn(Bun, "spawn").mockImplementation(((command: unknown, ...rest: unknown[]) => {
      const argv = Array.isArray(command) ? command : (command as { cmd: string[] }).cmd;
      spawned.push(String(argv[0]));
      return (realSpawn as (...args: unknown[]) => unknown)(command, ...rest);
    }) as never),
  ];
  for (const [module, names] of [[fsp, ["readdir", "opendir"]], [fs, ["readdirSync", "opendirSync"]]] as const) {
    for (const name of names) {
      const real = (module as Record<string, unknown>)[name] as (...args: unknown[]) => unknown;
      spies.push(spyOn(module as unknown as Record<string, never>, name as never).mockImplementation(((target: unknown, ...rest: unknown[]) => {
        listed.push(String(target));
        return real(target, ...rest);
      }) as never) as never);
    }
  }
  return {
    duRuns: async () => (await readFile(marker, "utf8").catch(() => "")).split("\n").filter(Boolean),
    spawned,
    listed,
    async restore() {
      for (const spy of spies) spy.mockRestore();
      process.env.PATH = originalPath;
      await rm(shim, { recursive: true, force: true });
    },
  };
}

/** Whether a path is one of the roots or below one. */
export function isUnder(candidate: string, roots: string[]): boolean {
  return roots.some((root) => candidate === root || candidate.startsWith(`${root}${path.sep}`));
}

export const DIRECTORY_SIZE_PROGRAMS = ["du", "find", "ls", "stat"];
