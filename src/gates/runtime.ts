// Runs one gate function in a container on the coordinator. The process sees only the gate's scripts folder
// (read-only) and the runner's executable, has no network, no environment and no view of Conveyor's process, and
// gets a copy of the context on its standard input. Its answer comes back as JSON and is checked here: anything
// but `{ pass: boolean, message?: string }` is an error, never a pass. A gate that cannot get its container is an
// error too: it never runs in Bubblewrap or on the host.

import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ImageSettings } from "../config/image-settings";
import { resolveFilesystemPath } from "../core/paths";
import { assertDockerIdentityMapped, assertServiceUser, removeContainer, renderContainerArgv, renderEnvironmentFile, withoutInheritedProxies } from "../isolation/container-launch";
import { hostPlatform, prepareImage, type ContainerEngine } from "../isolation/image-preparation";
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
  /** The engine that starts the gate's container (the root `settings.containerRuntime`); absent: every gate is an error. */
  runtime?: { engine: ContainerEngine; ociRuntime?: string | undefined } | undefined;
  /** The image a gate starts in when the call names none. */
  image?: ImageSettings | undefined;
  /** Bounds each engine call that prepares, stops or removes the container (default 10 s). */
  graceMs?: number | undefined;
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

/** What a gate's container is started with; every failure to get it is thrown, never worked around. */
interface GateContainer {
  argv: string[];
  env: Record<string, string>;
  name: string;
  executable: string;
  engine: ContainerEngine;
  /** Removes the private directory that holds the empty environment file. */
  cleanup(): Promise<void>;
}

export class GateRuntime {
  readonly #o: GateRuntimeOptions;

  constructor(options: GateRuntimeOptions) {
    this.#o = options;
  }

  /**
   * Evaluates `<file>#<function>` with the context and `with`, in a container of `image` (default: the runtime's).
   * Never throws: every problem is an `error` result.
   */
  async evaluate(reference: string, context: unknown, withValue: Record<string, unknown>, image: ImageSettings | undefined = this.#o.image): Promise<GateResult> {
    const parsed = parseGateReference(reference);
    if (!parsed) return { kind: "error", message: `${reference} is not <file>#<function>` };
    const located = resolveGateFile(this.#o.roots, parsed.file);
    if (!located.ok) return { kind: "error", message: located.error };
    let container: GateContainer | undefined;
    try {
      const payload = payloadOf({ file: located.file, name: parsed.file, fn: parsed.fn, context, with: withValue });
      container = await this.#container(located.root, image);
      return await this.#spawn(container, payload);
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    } finally {
      await container?.cleanup();
    }
  }

  /** Prepares the image and the engine and builds the command that starts the runner with the scripts folder read-only, no network and no environment. */
  async #container(root: string, image: ImageSettings | undefined): Promise<GateContainer> {
    const { runtime } = this.#o;
    if (!runtime) throw new Error("function gates start in a container on the coordinator, but settings.containerRuntime is not set: set it (engine docker or podman) in the root settings");
    if (!image) throw new Error("function gates start in a container on the coordinator, but no image applies to the gate: set settings.image");
    const graceMs = this.#o.graceMs ?? 10_000;
    const user = { uid: process.getuid!(), gid: process.getgid!() };
    assertServiceUser(user);
    await prepareImage({ engine: runtime.engine, ...image });
    const executable = Bun.which(runtime.engine, { PATH: process.env.PATH ?? "" });
    if (executable === null) throw new Error(`container engine ${runtime.engine} is not installed: install ${runtime.engine} and make it available on PATH`);
    // The engine client needs the service's own environment (daemon address, rootless runtime directory); the gate gets none of it.
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (runtime.engine === "docker") await assertDockerIdentityMapped(executable, env, graceMs);
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-gate-"));
    try {
      const environment = withoutInheritedProxies(runtime.engine, {});
      const environmentFile = path.join(directory, "environment");
      await writeFile(environmentFile, renderEnvironmentFile(environment), { mode: 0o600 });
      const name = `conveyor-gate-${randomBytes(6).toString("hex")}`;
      const runner = runnerCommand();
      const program = runner[0]!;
      const argv = [executable, ...renderContainerArgv({
        engine: runtime.engine, ociRuntime: runtime.ociRuntime, name, image: image.reference, platform: hostPlatform(), workdir: root,
        mounts: [{ source: root, target: root, readOnly: true }, { source: program, target: program, readOnly: true }],
        network: { mode: "none" }, environment, environmentFile, user, command: runner,
      })];
      return { argv, env, name, executable, engine: runtime.engine, cleanup: () => rm(directory, { recursive: true, force: true }) };
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  /** Runs the container's client on the payload within the time limit and reads its answer; a gate that runs past the limit has its container removed by name. */
  async #spawn(container: GateContainer, payload: string): Promise<GateResult> {
    const graceMs = this.#o.graceMs ?? 10_000;
    const child = Bun.spawn(container.argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: container.env });
    let timedOut = false;
    let finished = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, this.#o.timeoutMs);
    try {
      child.stdin.write(payload);
      await child.stdin.end();
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (timedOut) return { kind: "error", message: `timed out after ${this.#o.timeoutMs} ms` };
      finished = true;
      if (stdout.length > MAX_OUTPUT) return { kind: "error", message: `printed more than ${MAX_OUTPUT} characters` };
      return readAnswer(stdout, stderr, child.exitCode);
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    } finally {
      clearTimeout(timer);
      child.kill("SIGKILL");
      // Stopping the engine's client does not always stop its container: a container that did not end by itself is removed by name.
      if (!finished) await removeContainer(container.engine, container.executable, container.name, container.env, graceMs).catch(() => undefined);
    }
  }
}

/** Writes the context declaration into the scripts folder, where gate files import it as `./gate-context`. */
export async function installGateDeclaration(scriptsDirectory: string): Promise<void> {
  await mkdir(scriptsDirectory, { recursive: true });
  await writeFile(path.join(scriptsDirectory, "gate-context.d.ts"), declaration);
}
