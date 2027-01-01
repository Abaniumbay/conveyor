import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export interface FakeBwrap {
  /** The fake executable: put it where bubblewrap is looked up, or start a launch with it in place of `bwrap`. */
  executable: string;
  /** The arguments of every call, in order. */
  calls(): Promise<string[]>;
}

/**
 * A bubblewrap that fails a fixed way before it runs anything. On each call it logs its arguments; then, for the
 * first of `vanish` that still exists, it removes that path and fails with bubblewrap's report of a masked socket that
 * disappeared; with `failure` it fails with that message; otherwise it runs the real bubblewrap with the same arguments.
 */
export async function fakeBwrap(directory: string, options: { vanish?: readonly string[]; report?: (socket: string) => string; failure?: string; real?: string } = {}): Promise<FakeBwrap> {
  await mkdir(directory, { recursive: true });
  const executable = path.join(directory, "bwrap");
  const log = path.join(directory, "calls.log");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const lines = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${quote(log)}`,
    ...(options.vanish ?? []).flatMap((socket) => [
      `if [ -e ${quote(socket)} ]; then rm -rf ${quote(socket)}; echo ${quote((options.report ?? ((path) => `bwrap: Can't bind mount /oldroot/dev/null on ${path}: Unable to find "${path}" in mount table`))(socket))} >&2; exit 1; fi`,
    ]),
    ...(options.failure ? [`echo ${quote(options.failure)} >&2`, "exit 1"] : [`exec ${quote(options.real ?? Bun.which("bwrap") ?? "bwrap")} "$@"`]),
  ];
  await writeFile(executable, `${lines.join("\n")}\n`);
  await chmod(executable, 0o755);
  await writeFile(log, "");
  return { executable, calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean) };
}
