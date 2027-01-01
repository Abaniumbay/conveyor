// Runs one gate function in a confined process. The process sees only the gate's scripts folder
// (read-only), has no network, no environment and no view of Conveyor's process, and gets a copy of
// the context on its standard input. Its answer comes back as JSON and is checked here: anything
// but `{ pass: boolean, message?: string }` is an error, never a pass.

import { existsSync } from "node:fs";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { hostBubblewrap } from "../isolation/sandbox";
import { BUILD } from "../version";
import { INTERNAL } from "../self";
import declaration from "./gate-context.d.ts.txt" with { type: "text" };
import { parseGateReference, resolveGateFile } from "./files";

export type GateResult =
  | { kind: "passed"; message: string }
  | { kind: "failed"; message: string }
  | { kind: "error"; message: string };

export interface GateRuntimeOptions {
  /** The folders gate files are read from, in order; see `gateRoots`. */
  roots: readonly string[];
  /** How long one gate may run before it is stopped and counts as an error. */
  timeoutMs: number;
}

/** How long one gate may run before it counts as an error. */
export const GATE_TIME_LIMIT_MS = 10_000;

/** The longest answer a gate may print. */
const MAX_OUTPUT = 1_000_000;

// The program a confined process runs. It has no imports, so no Conveyor source is mounted for it.
const RUNNER = `
const input = JSON.parse(await Bun.stdin.text());
const send = async (value) => { await Bun.write(Bun.stdout, JSON.stringify(value)); process.exit(0); };
try {
  const module = await import(input.file);
  if (!Object.hasOwn(module, input.fn)) await send({ ok: false, error: "function " + input.fn + " is not exported by " + input.name });
  const gate = module[input.fn];
  if (typeof gate !== "function") await send({ ok: false, error: input.fn + " exported by " + input.name + " is not a function" });
  const value = await gate(input.context, input.with);
  await send({ ok: true, returned: value === undefined ? { none: true } : { value } });
} catch (error) {
  await send({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
`;

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (body: string) => () => Promise<void>;

/** The compiled executable cannot take a program on its command line; it runs the same one through an internal subcommand. */
export async function runGateProgram(): Promise<void> {
  await new AsyncFunction(RUNNER)();
}

function runnerCommand(): string[] {
  const executable = resolveFilesystemPath(process.execPath);
  return BUILD.compiled ? [executable, INTERNAL.gate] : [executable, "-e", `(async()=>{${RUNNER}})()`];
}

/** Checks a gate's answer and turns it into a result. */
function interpret(returned: unknown): GateResult {
  if (typeof returned !== "object" || returned === null || Array.isArray(returned)) {
    return { kind: "error", message: `returned ${returned === undefined ? "nothing" : JSON.stringify(returned)} instead of { pass: boolean, message?: string }` };
  }
  const answer = returned as Record<string, unknown>;
  const extra = Object.keys(answer).filter((key) => key !== "pass" && key !== "message");
  if (typeof answer.pass !== "boolean" || extra.length > 0 || (answer.message !== undefined && typeof answer.message !== "string")) {
    return { kind: "error", message: `returned ${JSON.stringify(returned)} instead of { pass: boolean, message?: string }` };
  }
  return { kind: answer.pass ? "passed" : "failed", message: answer.message ?? "" };
}

/** The bubblewrap command that runs the gate runner with the scripts folder read-only and no network, environment or other files. */
function sandboxCommand(root: string): string[] {
  const executable = resolveFilesystemPath(process.execPath);
  const mounts = ["--ro-bind", root, root];
  if (!executable.startsWith("/usr/") && existsSync(executable)) mounts.push("--ro-bind", executable, executable);
  return [
    hostBubblewrap(), "--unshare-net", "--unshare-pid", "--unshare-ipc", "--die-with-parent", "--new-session", "--clearenv",
    "--tmpfs", "/", "--dir", "/usr", "--ro-bind", "/usr", "/usr",
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
    ...mounts, "--remount-ro", "/", "--chdir", root, "--setenv", "HOME", "/tmp",
    "--", ...runnerCommand(),
  ];
}

/** The runner's input as JSON; throws when the context or `with` cannot be serialised. */
function payloadOf(input: unknown): string {
  try {
    return JSON.stringify(input);
  } catch (error) {
    throw new Error(`the gate input cannot be serialised: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The result of the runner's printed answer; a missing or unreadable answer is an error. */
function readAnswer(stdout: string, stderr: string, exitCode: number | null): GateResult {
  let answer: { ok: boolean; error?: string; returned?: { none?: true; value?: unknown } };
  try {
    answer = JSON.parse(stdout) as typeof answer;
  } catch {
    return { kind: "error", message: `stopped without an answer (exit ${exitCode}): ${stderr.trim().slice(0, 500) || "no output"}` };
  }
  if (!answer.ok) return { kind: "error", message: answer.error ?? "failed" };
  return interpret(answer.returned?.none ? undefined : answer.returned?.value);
}

export class GateRuntime {
  readonly #o: GateRuntimeOptions;

  constructor(options: GateRuntimeOptions) {
    this.#o = options;
  }

  /** Evaluates `<file>#<function>` with the context and `with`. Never throws: every problem is an `error` result. */
  async evaluate(reference: string, context: unknown, withValue: Record<string, unknown>): Promise<GateResult> {
    const parsed = parseGateReference(reference);
    if (!parsed) return { kind: "error", message: `${reference} is not <file>#<function>` };
    const located = resolveGateFile(this.#o.roots, parsed.file);
    if (!located.ok) return { kind: "error", message: located.error };
    try {
      const command = sandboxCommand(located.root);
      const payload = payloadOf({ file: located.file, name: parsed.file, fn: parsed.fn, context, with: withValue });
      return await this.#spawn(command, payload);
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Runs the sandboxed runner on the payload within the time limit and reads its answer. */
  async #spawn(command: string[], payload: string): Promise<GateResult> {
    const child = Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, this.#o.timeoutMs);
    try {
      child.stdin.write(payload);
      await child.stdin.end();
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (timedOut) return { kind: "error", message: `timed out after ${this.#o.timeoutMs} ms` };
      if (stdout.length > MAX_OUTPUT) return { kind: "error", message: `printed more than ${MAX_OUTPUT} characters` };
      return readAnswer(stdout, stderr, child.exitCode);
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
      child.kill("SIGKILL");
    }
  }
}

/** Writes the context declaration into the scripts folder, where gate files import it as `./gate-context`. */
export async function installGateDeclaration(scriptsDirectory: string): Promise<void> {
  await mkdir(scriptsDirectory, { recursive: true });
  await writeFile(path.join(scriptsDirectory, "gate-context.d.ts"), declaration);
}
