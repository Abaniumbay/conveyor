// The remote execution backend: a containerized script step runs on a worker, over a copy of its working folder, and
// what it changed comes back. Nothing here falls back to this host.

import { statSync } from "node:fs";
import path from "node:path";

import { CONTAINER_WORKSPACE } from "../isolation/container-launch";
import { containerEnvironment, type ContainerScriptJob } from "../isolation/script-launch";
import { log } from "../log/logger";
import { receiveCode, RETURN_CODE, SEND_CODE, sendCode, type CodeReceipt } from "../worker/code-exchange";
import type { WorkerCoordinator, WorkerJob } from "../worker/coordinator";
import { MAX_FILE_BYTES, MAX_OUTPUT_BYTES, OPEN_JOB, outputSchema, PREPARE_JOB, preparedSchema, readySchema, RUN_JOB, type ScriptSpec, type StopRequest } from "../worker/job-protocol";
import { ExchangeError, Incoming, say, sendFile } from "../worker/messages";
import { ConnectionLostError, type MultiplexedStream } from "../worker/multiplexer";
import { ExecutionLostError, type ExecutionBackend, type ExecutionProcess, type PreparedExecution, type ScriptJob } from "./types";

/** How long a connected worker may take to confirm that a job ended. */
const CONFIRM_MS = 10_000;
/** The largest bundle a script step may send back. */
const MAX_RETURNED_BYTES = 512 * 1024 * 1024;

export type RemoteWorkers = Pick<WorkerCoordinator, "take" | "close">;

type RemoteScript = ContainerScriptJob & { remote: NonNullable<ContainerScriptJob["remote"]> };

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Repeats an exchange whose connection was lost, for as long as the worker has the job. */
async function acrossConnections<T>(job: WorkerJob, label: string, exchange: (stream: MultiplexedStream) => Promise<T>): Promise<T> {
  for (;;) {
    const stream = await job.open(label);
    try {
      return await exchange(stream);
    } catch (error) {
      stream.reset();
      if (!(error instanceof ConnectionLostError)) throw error;
    }
  }
}

/** What to run, with every path of this host replaced by its content or by its place in the working folder. */
function describe(script: RemoteScript): { spec: Omit<ScriptSpec, "resources">; files: string[] } {
  const { folder } = script;
  const files: string[] = [];
  const content = (file: string) => {
    files.push(file);
    const { size, mode } = statSync(file);
    return { bytes: size, executable: (mode & 0o111) !== 0 };
  };
  const inside = (file: string) => (file.startsWith(`${folder}/`) ? { inside: path.relative(folder, file) } : null);
  const spec = {
    job: script.remote.job, key: script.key, image: script.image, interpreter: [...script.interpreter],
    script: inside(script.script) ?? { name: path.basename(script.script), ...content(script.script) },
    files: script.grants.map((grant) => (grant.target.startsWith(`${CONTAINER_WORKSPACE}/`) ? inside(grant.source) : null) ?? { target: grant.target, ...content(grant.source) }),
    environment: containerEnvironment(script),
    httpsHosts: script.egress ? [...script.egress.httpsHosts] : null,
    cache: script.cache ?? null, graceMs: script.graceMs,
  };
  const large = files.find((file) => Bun.file(file).size > MAX_FILE_BYTES);
  if (large) throw new Error(`${large} is larger than the ${MAX_FILE_BYTES} bytes a worker accepts`);
  return { spec, files };
}

/** Has the worker end a job and waits until nothing of it runs there. */
async function finish(job: WorkerJob): Promise<void> {
  job.stop();
  const late = Promise.withResolvers<"late">();
  const timer = setTimeout(() => late.resolve("late"), job.connected() ? CONFIRM_MS : 0);
  try {
    if ((await Promise.race([job.ended, late.promise])) !== "late") return;
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`worker ${job.worker} did not confirm that the job ended; it runs nowhere else until the worker does or its lease runs out`);
}

async function setUp(job: WorkerJob, script: RemoteScript, { spec, files }: ReturnType<typeof describe>): Promise<{ engine: string; receipt: CodeReceipt }> {
  const { remote } = script;
  const opening = await job.open(OPEN_JOB);
  await say(opening, { job: remote.job, lease: job.lease });
  await opening.end();
  await new Incoming(opening).line(readySchema);
  const receipt = await sendCode(await job.open(SEND_CODE), { job: remote.job, repository: remote.repositoryId, workspace: script.folder, branch: remote.branch, baseBranch: remote.baseBranch });
  const preparing = await job.open(PREPARE_JOB);
  await say(preparing, { ...spec, resources: job.limits } satisfies ScriptSpec);
  for (const file of files) await sendFile(preparing, file);
  await preparing.end();
  const { engine } = await new Incoming(preparing).line(preparedSchema);
  return { engine, receipt };
}

/** A running script on a worker. Its output survives a lost connection; the worker itself does not outlive its lease. */
class RemoteProcess implements ExecutionProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  /** The exit code, once the worker reported that the container is gone. */
  exitCode: number | null = null;
  #stop: StopRequest | null = null;
  #stream: MultiplexedStream | null = null;
  #started = false;
  #settled = false;
  readonly #received = { stdout: 0, stderr: 0 };
  readonly #controllers: Partial<Record<"stdout" | "stderr", ReadableStreamDefaultController<Uint8Array>>> = {};
  readonly #end = Promise.withResolvers<number>();
  #giveUp: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly job: WorkerJob, private readonly id: string, private readonly input: Uint8Array) {
    const output = (name: "stdout" | "stderr") => new ReadableStream<Uint8Array>({ start: (controller) => { this.#controllers[name] = controller; } });
    this.stdout = output("stdout");
    this.stderr = output("stderr");
    this.exited = this.#end.promise;
    acrossConnections(job, RUN_JOB, (stream) => this.#follow(stream)).then(
      (exit) => { this.exitCode = exit; this.#settle(() => this.#end.resolve(exit)); },
      (error: unknown) => this.#lose(reasonOf(error)),
    );
  }

  terminate(): void {
    this.#request("terminate");
  }

  kill(): void {
    this.#request("kill");
    // A worker that is away stops the job when it returns, or when its lease runs out.
    if (!this.#settled) this.#giveUp ??= setTimeout(() => this.#lose("it did not stop the script"), this.job.connected() ? CONFIRM_MS : 0);
  }

  /** Whether the script ended by itself and successfully. */
  get succeeded(): boolean {
    return this.exitCode === 0 && this.#stop === null;
  }

  #request(stop: StopRequest): void {
    if (this.#settled || this.#stop === "kill") return;
    this.#stop = stop;
    // A stream that breaks now is opened again, and the request is repeated on the new one.
    if (this.#stream) void say(this.#stream, { stop }).catch(() => undefined);
  }

  async #follow(stream: MultiplexedStream): Promise<number> {
    const incoming = new Incoming(stream);
    await say(stream, { job: this.id, input: this.#started ? null : this.input.byteLength, from: this.#received });
    if (!this.#started) await stream.write(this.input);
    this.#stream = stream;
    if (this.#stop) await say(stream, { stop: this.#stop });
    try {
      for (;;) {
        const message = await incoming.line(outputSchema);
        if ("exit" in message) return message.exit;
        if ("started" in message) this.#started = true;
        else if ("stdout" in message) await this.#receive(incoming, "stdout", message.stdout);
        else await this.#receive(incoming, "stderr", message.stderr);
      }
    } finally {
      this.#stream = null;
      stream.reset();
    }
  }

  #receive(incoming: Incoming, name: "stdout" | "stderr", bytes: number): Promise<void> {
    if (this.#received.stdout + this.#received.stderr + bytes > MAX_OUTPUT_BYTES) throw new ExchangeError("it sent more output than allowed");
    return incoming.bytes(bytes, (part) => {
      // Counted as it arrives: after a lost connection the worker goes on from exactly here.
      this.#received[name] += part.byteLength;
      if (!this.#settled) this.#controllers[name]?.enqueue(part.slice());
    });
  }

  #lose(reason: string): void {
    this.#settle(() => this.#end.reject(new ExecutionLostError(`the run on worker ${this.job.worker} was lost: ${reason}`)));
  }

  #settle(end: () => void): void {
    if (this.#settled) return;
    this.#settled = true;
    clearTimeout(this.#giveUp);
    for (const controller of Object.values(this.#controllers)) controller.close();
    end();
  }
}

async function prepareRemote(script: RemoteScript, workers: RemoteWorkers): Promise<PreparedExecution> {
  const { signal, remote, image } = script;
  const interrupted = () => new Error("the run was interrupted before the container started");
  if (signal?.aborted) throw interrupted();
  // Before a worker is taken: what cannot be sent needs none.
  const described = describe(script);
  const job = workers.take({
    id: remote.job, origin: { repositoryId: remote.repositoryId, itemId: remote.itemId, stageId: remote.stageId, stepId: remote.stepId },
    labels: remote.labels, ...script.resources,
    architecture: image.platform === undefined ? undefined : image.platform === "linux/arm64" ? "arm64" : "x64",
  });
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const abort = () => reject(interrupted());
  signal?.addEventListener("abort", abort, { once: true });
  let ready: Awaited<ReturnType<typeof setUp>>;
  try {
    const setup = setUp(job, script, described);
    setup.catch(() => undefined);
    ready = await Promise.race([setup, aborted]);
  } catch (error) {
    await finish(job).catch((failure: unknown) => log.warn("A worker's job may still run", { worker: job.worker }, failure));
    throw new Error(`worker ${job.worker}: ${reasonOf(error)}`, { cause: error });
  } finally {
    signal?.removeEventListener("abort", abort);
  }
  let process: RemoteProcess | null = null;
  let closed: Promise<void> | undefined;
  const close = async () => {
    try {
      // What a failed or stopped script left behind is dropped: the next attempt starts from the same files.
      if (process?.succeeded) await acrossConnections(job, RETURN_CODE, (stream) => receiveCode(stream, ready.receipt, { maxBytes: MAX_RETURNED_BYTES }));
    } finally {
      await finish(job).catch((error: unknown) => {
        // The worker already reported that the container is gone.
        if (process && process.exitCode !== null) log.warn("A worker did not confirm the end of a job", { worker: job.worker }, error);
        else throw error;
      });
    }
  };
  return {
    container: { engine: ready.engine },
    start: (input) => (process = new RemoteProcess(job, remote.job, new TextEncoder().encode(input))),
    close: () => (closed ??= close()),
  };
}

const isRemote = (job: ScriptJob): job is RemoteScript => job.confinement === "container" && job.remote !== undefined;

/** Runs the jobs placed on a worker there, and every other one with `local`. `workers` is absent while no worker can connect. */
export function placedBackend(local: ExecutionBackend, workers: () => RemoteWorkers | undefined): ExecutionBackend {
  return {
    agent: (job) => local.agent(job),
    async script(job) {
      if (!isRemote(job)) return local.script(job);
      const available = workers();
      if (!available) throw new Error("the step is placed on a worker, but the configuration has no workers");
      return prepareRemote(job, available);
    },
    async close() {
      await local.close?.();
      await workers()?.close();
    },
  };
}
