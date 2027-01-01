// The jobs on a worker. Each is a script or an agent run in a container over the job's own copy of the code, started
// through the same launch as on the coordinator's host. Whatever ends a job (the coordinator, the lease, the worker's own stop), its
// container, network and folders are gone before its lease is released.

import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";

import type { ExecutionBackend, ExecutionProcess, PreparedExecution } from "../execution/types";
import { CONTAINER_WORKSPACE, jobPodKey, podName, removeOwnedContainers, type ContainerMount } from "../isolation/container-launch";
import { prepareImage } from "../isolation/image-preparation";
import { composeDocument, environmentNames } from "../isolation/pod-services";
import type { ContainerScriptJob } from "../isolation/script-launch";
import { redact } from "../environment/evaluate";
import { log } from "../log/logger";
import type { WorkerClient } from "./client";
import { serveCode } from "./code-exchange";
import { prepareAgentRun } from "./agent-launch";
import { agentSpecSchema, MAX_AGENT_OUTPUT_BYTES, MAX_OUTPUT_BYTES, OPEN_JOB, openSchema, OUTPUT_CHUNK, PREPARE_AGENT, PREPARE_JOB, IMAGE_ID, imageRequestSchema, PREFLIGHT, preflightRequestSchema, type PreflightAnswer, type AgentSpec, type PreflightRequest, RETURN_FILES, returnFilesSchema, RUN_JOB, runSchema, scriptSpecSchema, stopSchema, type ScriptSpec, type SentFile } from "./job-protocol";
import { answer, say, type Incoming } from "./messages";
import type { MultiplexedStream } from "./multiplexer";
import { receivePrivateFiles, sendPrivateFiles, type PrivateRoots } from "./private-files";
import { ROUTE_REQUEST } from "./run-routes";
import { removeTree, type OriginRef, type WorkerRepositories } from "./repositories";
import type { WorkerStorage } from "./storage";
import { transferGit } from "../workspace/transfer";

/** Bounds each engine call that removes a leftover container. */
const REMOVE_MS = 30_000;
const STREAMS = ["stdout", "stderr"] as const;
type StreamName = (typeof STREAMS)[number];

/** A run's output on disk, so a connection that was lost can read on where it stopped. */
class Output {
  readonly written = { stdout: 0, stderr: 0 };
  end: { exit: number; processLimit?: number; memoryKilled?: true; memoryPeak?: number; shellMissing?: true } | { error: string } | null = null;
  #changed = Promise.withResolvers<void>();

  private constructor(private readonly files: Record<StreamName, FileHandle>, private readonly limit: number) {}

  static async open(directory: string, limit: number): Promise<Output> {
    const [stdout, stderr] = await Promise.all([open(path.join(directory, "stdout"), "wx+", 0o600), open(path.join(directory, "stderr"), "wx+", 0o600)]);
    return new Output({ stdout, stderr }, limit);
  }

  async append(name: StreamName, bytes: Uint8Array): Promise<void> {
    if (this.written.stdout + this.written.stderr + bytes.byteLength > this.limit) throw new Error(`it wrote more than ${this.limit} bytes of output`);
    await this.files[name].write(bytes, 0, bytes.byteLength, this.written[name]);
    this.written[name] += bytes.byteLength;
    this.#notify();
  }

  finish(end: NonNullable<Output["end"]>): void {
    this.end ??= end;
    this.#notify();
  }

  /** Sends everything from `from` on, as it is written, then how the run ended. */
  async follow(stream: MultiplexedStream, from: Record<StreamName, number>): Promise<void> {
    const sent = { ...from };
    for (;;) {
      // Taken before the check, so nothing that changes meanwhile is missed.
      const changed = this.#changed.promise;
      const end = this.end;
      for (const name of STREAMS) {
        while (sent[name] < this.written[name]) {
          const chunk = new Uint8Array(Math.min(OUTPUT_CHUNK, this.written[name] - sent[name]));
          const { bytesRead } = await this.files[name].read(chunk, 0, chunk.byteLength, sent[name]);
          await say(stream, { [name]: bytesRead });
          await stream.write(chunk.subarray(0, bytesRead));
          sent[name] += bytesRead;
        }
      }
      if (end) return say(stream, end);
      await changed;
    }
  }

  async close(): Promise<void> {
    this.finish({ error: "the job was stopped" });
    await Promise.all(STREAMS.map((name) => this.files[name].close()));
  }

  #notify(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }
}

interface Job {
  lease: string;
  stopped: AbortController;
  /** The streams that work on it, and when each is done. */
  work: Map<MultiplexedStream, Promise<void>>;
  workspace: string | null;
  prepared: PreparedExecution | null;
  /** The private folders of an agent run, and whether it may change its working folder. */
  agent: { roots: PrivateRoots; writable: boolean } | null;
  output: Output | null;
  process: ExecutionProcess | null;
  /** The run from its start until its container is gone. */
  run: Promise<void> | null;
}

export interface WorkerJobsOptions {
  /** Holds the jobs' private folders. */
  root: string;
  repositories: WorkerRepositories;
  storage: Pick<WorkerStorage, "use" | "done" | "imageId">;
  backend: Pick<ExecutionBackend, "script" | "agent">;
  leases: Pick<WorkerClient, "hold" | "open">;
  /** The executable of each harness type Conveyor knows. */
  harnesses: Readonly<Record<string, string>>;
  /** For a harness type that is more than its executable, how it is started here (see `HarnessPlugin.workerLaunch`). */
  launches?: Readonly<Record<string, (command: string) => { launched: string[]; mounts: string[] }>> | undefined;
  /** Marks this worker's containers. */
  owner: string;
  user: { uid: number; gid: number };
}

const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** The probe: what the image has of Git, each command and its version, and which hosts accept a connection under the container's network policy. */
export function probeScript(spec: Pick<PreflightRequest, "commands" | "hosts">): string {
  const lines = ["#!/bin/sh", 'if command -v git >/dev/null 2>&1; then echo "git ok"; else echo "git missing"; fi'];
  for (const name of spec.commands) {
    lines.push(`if command -v ${quote(name)} >/dev/null 2>&1; then v=$( (${quote(name)} --version </dev/null 2>&1 || true) | head -n 1 ); echo "command ${name} found $v"; else echo "command ${name} missing"; fi`);
  }
  if (spec.hosts.length > 0) {
    // A host is reachable when the network policy lets a tunnel to it through (the proxy's 200) and something answers there: what a
    // server of that port sends to bytes it does not understand. A host the policy refuses, one that is down and one that accepts and
    // never answers are all unreachable, within the time limit of nc.
    lines.push(
      'if command -v nc >/dev/null 2>&1; then',
      '  proxy="${HTTPS_PROXY:-${https_proxy:-}}"; proxy="${proxy#*://}"; proxy="${proxy%%/*}"',
      '  try() { [ -n "$proxy" ] || return 1; r=$( (printf "CONNECT %s:443 HTTP/1.1\\r\\nHost: %s:443\\r\\n\\r\\n" "$1" "$1"; sleep 1; printf "HEAD / HTTP/1.0\\r\\n\\r\\n"; sleep 1) | nc -w 3 "${proxy%:*}" "${proxy##*:}" 2>/dev/null | tr -d "\\r" ); case "$r" in "HTTP/1.1 200"*) [ -n "$(printf "%s\\n" "$r" | sed -n "3,\\$p")" ];; *) return 1;; esac; }',
      'else try() { return 2; }; echo "tool none"; fi',
      ...spec.hosts.map((host) => `if try ${quote(host)}; then echo "host ${host} ok"; else echo "host ${host} fail"; fi`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** What the probe printed, as observations; a line it did not print is an observation it could not make. */
function readProbe(output: string, spec: Pick<PreflightRequest, "commands" | "hosts">): Pick<PreflightAnswer, "git" | "commands" | "hosts"> {
  const lines = output.split("\n");
  const commands: PreflightAnswer["commands"] = {};
  const hosts: Record<string, boolean> = {};
  let tool = true;
  for (const line of lines) {
    const command = /^command (\S+) (missing|found)(?: (.*))?$/.exec(line);
    if (command && spec.commands.includes(command[1]!)) commands[command[1]!] = command[2] === "missing" ? { found: false } : { found: true, version: (command[3] ?? "").slice(0, 500) };
    const host = /^host (\S+) (ok|fail)$/.exec(line);
    if (host && spec.hosts.includes(host[1]!)) hosts[host[1]!] = host[2] === "ok";
    if (line === "tool none") tool = false;
  }
  for (const name of spec.commands) commands[name] ??= { found: false };
  return { git: lines.includes("git ok"), commands, hosts: spec.hosts.length === 0 ? {} : tool ? Object.fromEntries(spec.hosts.map((host) => [host, hosts[host] ?? false])) : null };
}

/** A job's folder has a short name: the run network puts sockets in it, and their paths are limited to about a hundred bytes. */
const folderName = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);

/** The last 2,000 characters a stream wrote. */
async function endOf(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = "";
  for await (const bytes of stream) text = (text + new TextDecoder().decode(bytes)).slice(-2_000);
  return text;
}

/** The longest path of a socket that a job below `root` needs. */
export const jobSocketPath = (root: string) => path.join(root, folderName(""), "net", "control.sock");

export class WorkerJobs {
  readonly #options: WorkerJobsOptions;
  readonly #jobs = new Map<string, Job>();

  private constructor(options: WorkerJobsOptions) {
    this.#options = options;
  }

  /** Opens the folder, after removing what an earlier process that died left running and on disk. */
  static async open(options: WorkerJobsOptions): Promise<WorkerJobs> {
    const podman = Bun.which("podman", { PATH: process.env.PATH ?? "" });
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (podman) await removeOwnedContainers(podman, options.owner, environment, REMOVE_MS);
    await removeTree(options.root);
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    return new WorkerJobs(options);
  }

  /** Answers a stream the coordinator opened. */
  async serve(stream: MultiplexedStream): Promise<void> {
    const done = Promise.withResolvers<void>();
    let mine: Job | undefined;
    const claim = (id: string): Job => {
      const job = this.#jobs.get(id);
      if (!job || job.stopped.signal.aborted) throw new Error(`job ${id} is not here`);
      mine = job;
      job.work.set(stream, done.promise);
      return job;
    };
    const steps: Record<string, (incoming: Incoming) => Promise<void>> = {
      [OPEN_JOB]: (incoming) => this.#open(stream, incoming),
      [PREPARE_JOB]: (incoming) => this.#prepare(stream, incoming, claim),
      [PREPARE_AGENT]: (incoming) => this.#prepareAgent(stream, incoming, claim),
      [RUN_JOB]: (incoming) => this.#run(stream, incoming, claim),
      [RETURN_FILES]: (incoming) => this.#returnFiles(stream, incoming, claim),
      [IMAGE_ID]: (incoming) => this.#imageId(stream, incoming),
      [PREFLIGHT]: (incoming) => this.#preflight(stream, incoming),
    };
    try {
      const step = steps[stream.label];
      if (step) await answer(stream, step);
      else if (!(await serveCode(stream, this.#options.repositories, claim, (id, refs) => this.#setOrigin(claim(id), id, refs)))) stream.reset();
    } finally {
      mine?.work.delete(stream);
      done.resolve();
    }
  }

  async #open(stream: MultiplexedStream, incoming: Incoming): Promise<void> {
    const { job: id, lease } = await incoming.line(openSchema);
    if (this.#jobs.has(id)) throw new Error(`job ${id} is already here`);
    const job: Job = { lease, stopped: new AbortController(), work: new Map(), workspace: null, prepared: null, agent: null, output: null, process: null, run: null };
    this.#options.leases.hold(lease, () => this.#stop(id, job));
    this.#jobs.set(id, job);
    log.info("A job started", { job: id });
    await say(stream, { ready: true });
  }

  async #prepare(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const spec = await incoming.line(scriptSpecSchema);
    const job = claim(spec.job);
    if (job.prepared) throw new Error("the job was already prepared");
    const directory = this.#folder(spec.job);
    await mkdir(path.join(directory, "files"), { recursive: true, mode: 0o700 });
    const script = await this.#launch(spec, directory, incoming, job.stopped.signal);
    job.output = await Output.open(directory, MAX_OUTPUT_BYTES);
    const uses = { image: spec.image.reference, volume: spec.cache?.volume };
    await this.#options.storage.use(spec.job, uses);
    const prepared = await this.#options.backend.script(script);
    job.prepared = prepared;
    await this.#options.storage.use(spec.job, uses);
    // Stopped meanwhile: the stop waits for this stream and then closes what was prepared.
    const pod = typeof script.pod === "string" ? script.pod : "";
    const compose = spec.services.length > 0 ? { compose: { pod, document: composeDocument({ name: pod, container: { image: spec.image.reference, environment: [...environmentNames({ ...spec.environment, HOME: "", TMPDIR: "" }, spec.services)] }, services: spec.services }) } } : {};
    await say(stream, { engine: prepared.container?.engine ?? "podman", ...compose });
  }

  /** Which image the engine holds under a reference now: what a step that ran here would start from. */
  async #imageId(stream: MultiplexedStream, incoming: Incoming): Promise<void> {
    const { reference, pull, platform } = await incoming.line(imageRequestSchema);
    // Only a policy that pulls changes the image (as a job's own preparation would); otherwise the image held is reported and nothing is fetched.
    if (pull === "always") await prepareImage({ engine: "podman", reference, ...(pull ? { pull } : {}), ...(platform ? { platform } : {}) });
    await say(stream, { id: await this.#options.storage.imageId(reference) });
  }

  /**
   * Checks an environment outside any job: a probe container of the job's image, started through the same launch as a script
   * (its sandbox, resources, network policy and services) over an empty folder. Everything it started is gone when this ends.
   */
  async #preflight(stream: MultiplexedStream, incoming: Incoming): Promise<void> {
    const spec = await incoming.line(preflightRequestSchema);
    const stopped = new AbortController();
    const timer = setTimeout(() => stopped.abort(), spec.timeoutMs);
    const directory = this.#folder(`preflight-${spec.key}-${randomBytes(4).toString("hex")}`);
    let prepared: PreparedExecution | null = null;
    let outcome: PreflightAnswer | Error;
    try {
      outcome = await this.#probe(spec, directory, stopped.signal, (value) => { prepared = value; });
      if (stopped.signal.aborted) outcome = new Error("the check reached its time limit");
    } catch (error) {
      outcome = error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
      stopped.abort();
    }
    // Nothing of the probe is left when the coordinator hears of it.
    await (prepared as PreparedExecution | null)?.close().catch((error: unknown) => log.warn("A preflight container could not be removed", {}, error));
    await removeTree(directory);
    if (outcome instanceof Error) throw outcome;
    await say(stream, outcome);
  }

  async #probe(spec: PreflightRequest, directory: string, signal: AbortSignal, keep: (prepared: PreparedExecution) => void): Promise<PreflightAnswer> {
    const { harnesses } = this.#options;
    const hostGit = Bun.which("git", { PATH: process.env.PATH ?? "" }) !== null;
    const harness = spec.harness === null ? null : { startable: Object.hasOwn(harnesses, spec.harness) && Bun.which(harnesses[spec.harness]!, { PATH: process.env.PATH ?? "" }) !== null };
    const answer: PreflightAnswer = { imageId: null, image: { ok: true }, sandbox: { ok: true }, servicesFailed: [], git: spec.launch === "agent" ? false : hostGit, commands: {}, hosts: null, harness };
    const unprepared = await this.#imageFailure(spec);
    if (unprepared) return { ...answer, image: unprepared };
    answer.imageId = await this.#options.storage.imageId(spec.image.reference);
    // A service that was not ready is a finding and is left out of the next start, so the services after it are still observed.
    const failed: string[] = [];
    let services = spec.services;
    for (let attempt = 0; ; attempt++) {
      const started = await this.#startProbe({ ...spec, services }, path.join(directory, `attempt-${attempt}`), signal, keep);
      if ("service" in started) {
        failed.push(started.service);
        services = services.filter((one) => one.name !== started.service);
      } else if ("sandbox" in started) return { ...answer, sandbox: started.sandbox, servicesFailed: failed };
      else {
        const probed = await this.#observe(spec, started, answer, signal);
        // A script's code goes through the Git of this worker's host; only an agent's image must hold Git itself.
        return { ...answer, ...probed, servicesFailed: failed, git: spec.launch === "agent" ? probed.git : hostGit };
      }
    }
  }

  /** The failure to prepare the probe's image, if any. */
  async #imageFailure(spec: PreflightRequest): Promise<{ ok: false; message: string; unbuilt: boolean } | null> {
    try {
      await prepareImage({ engine: "podman", reference: spec.image.reference, pull: spec.image.pull, ...(spec.image.platform ? { platform: spec.image.platform } : {}) });
      return null;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
      return { ok: false, message, unbuilt: /no image found in (?:image index|manifest list) for architecture|no matching manifest for /i.test(message) };
    }
  }

  /** Starts the probe's container: the one prepared, the service that was not ready, or why the sandbox did not start. */
  async #startProbe(spec: PreflightRequest, directory: string, signal: AbortSignal, keep: (prepared: PreparedExecution) => void): Promise<{ run: PreparedExecution; folder: string } | { service: string } | { sandbox: { ok: false; message: string } }> {
    const { owner, user } = this.#options;
    const folder = path.join(directory, "folder");
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const scratch = path.join(directory, "run");
    await Bun.write(path.join(folder, "probe.sh"), probeScript(spec), { mode: 0o700 });
    const real = await realpath(folder);
    const job: ContainerScriptJob = {
      confinement: "container", pod: podName(spec.key, randomBytes(4).toString("hex")), services: spec.services, key: spec.key, folder: real, script: path.join(real, "probe.sh"), interpreter: ["sh"], grants: [], hidden: [], user, signal,
      directories: { directory: scratch, network: path.join(directory, "net"), home: path.join(scratch, "home"), scratch: path.join(scratch, "scratch") },
      egress: spec.httpsHosts ? { httpsHosts: spec.httpsHosts } : undefined,
      runtime: { engine: "podman", owner }, image: spec.image, environment: {}, cache: undefined, resources: spec.resources, graceMs: spec.graceMs,
    };
    try {
      const run = spec.launch === "agent" ? await this.#prepareAgentProbe(spec, directory, real, signal) : await this.#options.backend.script(job);
      if ("missing" in run) return { sandbox: { ok: false, message: `the probe could not be started: ${run.missing.join(", ")}` } };
      keep(run);
      return { run, folder: real };
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
      const service = /the service (\S+) was not ready/.exec(message)?.[1];
      return service ? { service } : { sandbox: { ok: false, message } };
    }
  }

  /** Runs the started probe and reads what it saw. */
  async #observe(spec: PreflightRequest, started: { run: PreparedExecution; folder: string }, answer: PreflightAnswer, signal: AbortSignal): Promise<Pick<PreflightAnswer, "git" | "commands" | "hosts" | "sandbox" | "harness">> {
    const running = started.run.start("");
    signal.addEventListener("abort", () => running.kill(), { once: true });
    const read = async (name: "stdout" | "stderr") => { let text = ""; for await (const bytes of running[name]) text += new TextDecoder().decode(bytes); return text; };
    const [out, err, code] = await Promise.all([read("stdout"), read("stderr"), running.exited.catch(() => 1)]);
    const empty = { git: answer.git, commands: answer.commands, hosts: answer.hosts, harness: answer.harness };
    // What `podman run` exits with when the container could not be created or its command invoked: the sandbox did not start.
    if ([125, 126, 127].includes(code) && !out.includes("git ")) {
      // The coordinator reports only the phrases it knows of an engine's message; the whole end of it is kept here, on the worker.
      log.warn("A preflight container did not start", { image: spec.image.reference, exit: code, output: redact(err.trim().slice(-2_000), []) });
      return { ...empty, sandbox: { ok: false, message: (err.trim() || `the engine exited with ${code}`).slice(0, 2_000) } };
    }
    const probed = readProbe(out, spec);
    const harness = spec.launch === "agent" && answer.harness?.startable ? { startable: await this.#harnessStarts(spec, path.dirname(started.folder), started.folder, signal) } : answer.harness;
    return { ...probed, sandbox: { ok: true }, harness };
  }

  /** Whether the installed harness starts through the launch of an agent run: its executable is there, but its interpreter or libraries may not be in this image or sandbox. */
  async #harnessStarts(spec: PreflightRequest, directory: string, workspace: string, signal: AbortSignal): Promise<boolean> {
    // A short name: the sockets below it must fit the operating system's path limit, and a real run is not this deep.
    const folder = path.join(directory, "h");
    await mkdir(folder, { mode: 0o700 });
    let run: PreparedExecution | undefined;
    try {
      const prepared = await this.#prepareAgentProbe({ ...spec, key: `${spec.key}-harness`, services: [] }, folder, workspace, signal, true);
      if ("missing" in prepared) return false;
      run = prepared;
      const started = run.start("");
      signal.addEventListener("abort", () => started.kill(), { once: true });
      const [code, out, err] = await Promise.all([started.exited.catch(() => 1), endOf(started.stdout), endOf(started.stderr)]);
      // The result only says whether it started, so what it wrote is kept here, on the worker.
      if (code !== 0) log.warn("The agent tool did not start in this environment", { harness: spec.harness, exit: code, output: redact(err.trim() || out.trim(), []) });
      return code === 0;
    } catch (error) {
      log.warn("The agent tool could not be checked in this environment", { harness: spec.harness }, error);
      return false;
    } finally {
      await run?.close().catch((error: unknown) => log.warn("A harness check could not be removed", {}, error));
    }
  }

  /** The probe of an agent environment: started through the launch of an agent run (its mounts, sandbox, resources, network policy and services), running `probe.sh` where the harness would start. */
  async #prepareAgentProbe(spec: PreflightRequest, directory: string, workspace: string, signal: AbortSignal, start = false): Promise<PreparedExecution | { missing: string[] }> {
    const { harnesses, owner, backend, leases, launches } = this.#options;
    const searchPath = { PATH: process.env.PATH ?? "" };
    const named = spec.harness !== null && Object.hasOwn(harnesses, spec.harness) ? Bun.which(harnesses[spec.harness]!, searchPath) : null;
    const run = await realpath(directory);
    const home = path.join(run, "agent-home");
    await mkdir(home, { mode: 0o700 });
    const agent = path.join(run, "agent");
    await mkdir(agent, { mode: 0o700 });
    const scratch = path.join(agent, "scratch");
    // A harness that is not installed here is checked on its own; the probe still needs something to mount where the harness would be.
    let executable = named ?? undefined;
    if (!executable) {
      executable = path.join(agent, "harness");
      await Bun.write(executable, "#!/bin/sh\nexit 0\n");
      // The mount plan requires an executable file, as a run of the harness does.
      await chmod(executable, 0o755);
    }
    const agentSpec: AgentSpec = {
      job: spec.key, image: spec.image, harness: spec.harness ?? "sh", releaseManifest: null, arguments: start ? ["--version"] : [], environment: {}, writable: spec.writable ?? false,
      home, scratch, result: null, emptyFolders: [], writableFolders: [], files: [], programs: {}, httpsHosts: spec.httpsHosts ?? [], controlPlaneHosts: [],
      mcpPort: null, relay: null, resources: spec.resources, services: spec.services, graceMs: spec.graceMs,
    };
    return prepareAgentRun({
      spec: agentSpec, backend, owner, signal, harness: executable,
      // The harness check starts the harness itself, as its runs do (its own launch and mounts); the other probe runs `probe.sh` where it would start.
      ...(start ? { own: spec.harness !== null && launches && Object.hasOwn(launches, spec.harness) ? launches[spec.harness] : undefined } : { argv: ["/bin/sh", path.posix.join(CONTAINER_WORKSPACE, "probe.sh")] }),
      pod: podName(spec.key, randomBytes(4).toString("hex")),
      open: (stopped) => leases.open(ROUTE_REQUEST, stopped),
      folders: { directory: agent, workspace, objects: workspace, roots: { home }, files: [] },
    });
  }

  async #prepareAgent(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const spec = await incoming.line(agentSpecSchema);
    const job = claim(spec.job);
    if (job.output) throw new Error("the job was already prepared");
    const { repositories, storage, backend, leases, harnesses, launches, owner } = this.#options;
    await mkdir(path.join(this.#folder(spec.job), "files"), { recursive: true, mode: 0o700 });
    const directory = await realpath(this.#folder(spec.job));
    job.output = await Output.open(directory, MAX_AGENT_OUTPUT_BYTES);
    const roots: PrivateRoots = { home: path.join(directory, "home"), ...(spec.result ? { result: path.join(directory, "result") } : {}) };
    for (const root of Object.values(roots)) if (root) await mkdir(root, { mode: 0o700 });
    const files: string[] = [];
    for (const [index, file] of spec.files.entries()) files.push(await this.#receive(incoming, file, path.join(directory, "files", String(index)), "file"));
    await receivePrivateFiles(incoming, roots);
    const harness = Object.hasOwn(harnesses, spec.harness) ? harnesses[spec.harness] : undefined;
    await storage.use(spec.job, { image: spec.image.reference });
    const pod = podName(jobPodKey(spec.job), randomBytes(4).toString("hex"));
    const prepared = await prepareAgentRun({
      spec, backend, owner, pod, signal: job.stopped.signal,
      harness: harness && Bun.which(harness, { PATH: process.env.PATH ?? "" }) ? harness : undefined,
      own: launches && Object.hasOwn(launches, spec.harness) ? launches[spec.harness] : undefined,
      open: (signal) => leases.open(ROUTE_REQUEST, signal),
      folders: { directory, workspace: await realpath(repositories.workspace(spec.job)), objects: await realpath(repositories.objects(spec.job)), roots, files },
    });
    await storage.use(spec.job, { image: spec.image.reference });
    if ("missing" in prepared) return say(stream, prepared);
    job.agent = { roots, writable: spec.writable };
    job.prepared = prepared;
    const compose = spec.services.length > 0 ? { compose: { pod, document: composeDocument({ name: pod, container: { image: spec.image.reference, environment: environmentNames(spec.environment, spec.services) }, services: spec.services }) } } : {};
    await say(stream, { engine: prepared.container?.engine ?? "podman", ...compose });
  }

  async #returnFiles(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const request = await incoming.line(returnFilesSchema);
    const { agent, output } = claim(request.job);
    // While it runs, what is read here could be replaced by a link out of its folders.
    if (!agent || !output?.end) throw new Error("the run has not ended");
    const visible = (await readdir(agent.roots.home)).filter((name) => !name.startsWith("."));
    await sendPrivateFiles(stream, agent.roots, [...request.paths, ...visible.map((name) => ({ root: "home" as const, path: name }))]);
  }

  /** Moves origin's refs in a job's repository. Git runs where the job does, since the job may have changed the repository's configuration. */
  async #setOrigin(job: Job, id: string, refs: readonly OriginRef[]): Promise<void> {
    if (!job.agent) throw new Error("only an agent run can be told what changed on origin");
    const git = job.agent.writable ? null : await transferGit(this.#options.repositories.workspace(id));
    for (const { ref, commit } of refs) {
      if (git) await git(["update-ref", ref, commit]);
      else await job.prepared!.execute!(["git", "update-ref", ref, commit]);
    }
  }

  /** The launch of a spec on this machine: every path in it is one of this worker's own. */
  async #launch(spec: ScriptSpec, directory: string, incoming: Incoming, signal: AbortSignal): Promise<ContainerScriptJob> {
    const { repositories, owner, user } = this.#options;
    const folder = await realpath(repositories.workspace(spec.job));
    const inFolder = async (relative: string) => {
      const file = path.join(folder, relative);
      const real = await realpath(file).catch(() => null);
      if (real === null) throw new Error(`${relative} did not come with the code: ignored files stay on the coordinator`);
      // A link could lead to a file of this machine.
      if (real !== file) throw new Error(`${relative} is not a plain file of the working folder`);
      return file;
    };
    let received = 0;
    const receive = (file: SentFile, name: string) => {
      received += 1;
      return this.#receive(incoming, file, path.join(directory, "files", String(received)), name);
    };
    const script = "inside" in spec.script ? await inFolder(spec.script.inside) : await receive(spec.script, spec.script.name);
    const grants: ContainerMount[] = [];
    for (const file of spec.files) {
      grants.push("inside" in file
        ? { source: await inFolder(file.inside), target: path.posix.join(CONTAINER_WORKSPACE, file.inside), readOnly: true }
        : { source: await receive(file, "file"), target: file.target, readOnly: true });
    }
    // The job's repository borrows its commits; without them Git works on nothing there.
    const objects = await realpath(repositories.objects(spec.job));
    grants.push({ source: objects, target: objects, readOnly: true });
    const scratch = path.join(directory, "run");
    return {
      confinement: "container", pod: podName(spec.key, randomBytes(4).toString("hex")), services: spec.services, key: spec.key, folder, script, interpreter: spec.interpreter, grants, hidden: [], user, signal,
      directories: { directory: scratch, network: path.join(directory, "net"), home: path.join(scratch, "home"), scratch: path.join(scratch, "scratch") },
      egress: spec.httpsHosts ? { httpsHosts: spec.httpsHosts } : undefined,
      runtime: { engine: "podman", owner }, image: spec.image, environment: spec.environment,
      cache: spec.cache ?? undefined, resources: spec.resources, graceMs: spec.graceMs,
    };
  }

  async #receive(incoming: Incoming, { bytes, executable }: SentFile, directory: string, name: string): Promise<string> {
    await mkdir(directory, { mode: 0o700 });
    const file = path.join(directory, name);
    if ((await incoming.file(bytes, file)) === null) await Bun.write(file, "");
    if (executable) await chmod(file, 0o700);
    return file;
  }

  async #run(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const request = await incoming.line(runSchema);
    const job = claim(request.job);
    const { output, prepared } = job;
    if (!output || !prepared) throw new Error("the job was not prepared");
    if (request.input !== null) {
      const input: Uint8Array[] = [];
      await incoming.bytes(request.input, (part) => input.push(part.slice()));
      if (job.stopped.signal.aborted) throw new Error("the job was stopped");
      job.run ??= this.#start(job, output, prepared, Buffer.concat(input).toString());
    }
    if (!job.run) throw new Error("the job was not started");
    await say(stream, { started: true });
    const { process } = job;
    void (async () => {
      for (;;) process?.[(await incoming.line(stopSchema)).stop]();
    })().catch(() => undefined);
    await output.follow(stream, request.from);
  }

  /** Runs the process to its end and removes its container; how it ended is in `output`. */
  #start(job: Job, output: Output, prepared: PreparedExecution, input: string): Promise<void> {
    const process = prepared.start(input);
    job.process = process;
    const keep = async (name: StreamName) => { for await (const bytes of process[name]) await output.append(name, bytes); };
    const watch = prepared.container?.watchProcessLimit?.();
    return (async () => {
      try {
        const exit = await Promise.all([keep("stdout"), keep("stderr")]).then(() => process.exited);
        // Asked before the close, which removes what is left of the container; only a run that failed is told.
        const limit = await watch?.finish();
        await prepared.close();
        output.finish({ exit, ...(exit !== 0 && limit ? { processLimit: limit } : {}), ...(exit !== 0 && watch?.shellMissing ? { shellMissing: true as const } : {}), ...(watch?.killedForMemory ? { memoryKilled: true as const, ...(watch.memoryPeak !== null ? { memoryPeak: watch.memoryPeak } : {}) } : {}) });
      } catch (error) {
        await watch?.finish().catch(() => undefined);
        process.kill();
        // The coordinator only learns that the job did not end; the reason (a pod that stays) is kept here.
        log.warn("A job could not be closed", {}, error);
        output.finish({ error: error instanceof Error ? error.message : String(error) });
      }
    })();
  }

  /** Ends a job and removes all of it; rejects when its container may still run. */
  async #stop(id: string, job: Job): Promise<void> {
    job.stopped.abort();
    job.process?.kill();
    // Streams that wait for the coordinator end with an error; a preparation under way comes to its end.
    for (const stream of job.work.keys()) stream.reset();
    await job.run;
    await job.output?.close();
    job.output = null;
    await Promise.all(job.work.values());
    await job.prepared?.close();
    await removeTree(this.#folder(id));
    await this.#options.repositories.finish(id);
    this.#options.storage.done(id);
    this.#jobs.delete(id);
    log.info("A job ended", { job: id });
  }

  #folder(id: string): string {
    return path.join(this.#options.root, folderName(id));
  }
}
