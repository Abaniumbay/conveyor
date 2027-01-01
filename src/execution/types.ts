// The execution port: where a script step's or an agent run's process is started. A job says what to run and
// what it may see, by role (working folder, private home, scratch, grants); the backend decides how that becomes
// a confined process and controls it. Callers never know which backend runs the job.

import type { PreflightAnswer, PreflightRequestInput } from "../worker/job-protocol";
import type { AgentContainer } from "../isolation/agent-container";
import type { AgentNetworkPolicy, RunRelay } from "../isolation/run-network";
import type { AgentFilesystemOptions } from "../isolation/sandbox";
import type { ScriptConfinement } from "../isolation/script-launch";

/** The machine that ran a job was lost or failed it: nothing is known about how the process ended. */
export class ExecutionLostError extends Error {
  override readonly name = "ExecutionLostError";
}

/** No worker can take the job now; the message says what is missing. Nothing of it was started. */
export class NoWorkerError extends Error {
  override readonly name = "NoWorkerError";

  /** `earlierAttempt`: a worker still holds an attempt at the same step, so it must not run anywhere else either. */
  constructor(message: string, readonly earlierAttempt = false, /** The open environment problems that turned every worker that fits away, when that is the reason. */ readonly environment?: string) {
    super(message);
  }
}

/** Watches a container's own pids and memory accounting while it runs, since `--rm` removes the container and its cgroup with it. */
export interface ProcessLimitWatch {
  /** Stops watching; the limit the container reached while it ran, or null when it never rejected a fork. */
  finish(): Promise<number | null>;
  /** Whether the container's memory controller killed a process of it during the run; known once `finish` returned. */
  readonly killedForMemory: boolean;
  /** The highest memory use in bytes the container recorded; null when it recorded none. Known once `finish` returned. */
  readonly memoryPeak: number | null;
  /** Whether the container's command wrapper (the memory-kill capture) never ended inside it, so its shell never ran; known once `finish` returned. */
  readonly shellMissing: boolean;
}

/** A started process: its output as it is written, its end, and the two ways to stop it. */
export interface ExecutionProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolves with the exit code when the process ended; rejects with an `ExecutionLostError` when that can never be known. */
  readonly exited: Promise<number>;
  /** Once it exited non-zero: the process limit its container reached during the run; null or absent when it never reached it. */
  readonly processLimit?: number | null | undefined;
  /** Once it exited: whether its container killed a process of it for exceeding the container's memory limit, whatever the exit code. */
  readonly memoryKilled?: boolean | undefined;
  /** With a memory kill: the highest memory use in bytes its container recorded; null or absent when it recorded none. */
  readonly memoryPeak?: number | null | undefined;
  /** Once it exited non-zero: whether its container's command wrapper never ended, which is how an image without /bin/sh looks when the engine's own message was lost. */
  readonly shellMissing?: boolean | undefined;
  /** Asks the process to stop; safe after it ended. */
  terminate(): void;
  /** Ends the process at once; safe after it ended. */
  kill(): void;
}

/** A job whose confinement and network are set up but whose process has not started. */
export interface PreparedExecution {
  /** The worker that runs the job; absent when it runs here, on the coordinator. */
  readonly worker?: { id: string; name: string } | undefined;
  /** Present when the process starts in a container: the engine whose start failures are infrastructure errors. */
  readonly container?: { engine: string; watchProcessLimit?: (() => ProcessLimitWatch) | undefined; /** The memory limit in bytes the container got; absent when it has none or it is not known. */ memory?: number | undefined } | undefined;
  /** Runs another command in the running container of an agent run; absent without one. */
  execute?(command: readonly string[]): Promise<void>;
  /** Starts the process with `input` on its stdin, closed after it. Called at most once. */
  start(input: string): ExecutionProcess;
  /** Releases the job's network, container and launch files; safe to call more than once. */
  close(): Promise<void>;
}

/** What a harness needs to know about its run's network to write its command line. */
export interface AgentLaunchContext {
  /** The harness executable as the job sees it. */
  command: string;
  /** The proxy variables for the commands the harness runs; empty without a network policy. */
  commandEnvironment: Record<string, string>;
  /** Values for the harness's commands that must stay out of the engine's arguments (a service's connection values); a harness delivers them through a private file. */
  privateEnvironment?: Record<string, string> | undefined;
  /** The credential relay's endpoint and placeholder, when the policy has one. */
  relay?: RunRelay | undefined;
}

export interface AgentLaunch {
  /** The harness executable and its arguments. */
  argv: string[];
  environment: Record<string, string>;
  /** Files the harness wrote for this launch, which its process may read but not change. */
  files?: readonly string[] | undefined;
}

/** One agent run: a harness process over its working folder, private home, scratch and declared grants. */
export interface AgentJob {
  /** The harness executable and the mounts of the run, each by its role. */
  filesystem: AgentFilesystemOptions;
  /** The run's private directory for its network endpoints and launch files; the backend creates it before `launch`. */
  directory: string;
  /** Absent: the run keeps the host's network. A container job always has a policy. */
  network?: AgentNetworkPolicy | undefined;
  /** Set: the harness starts in this container, never in Bubblewrap. */
  container?: AgentContainer | undefined;
  /** Without a network policy, only give the run a private /tmp (a full-access Codex run). */
  privateTmpOnly?: boolean | undefined;
  /** Paths in the private home, or the result directory, that the caller reads after the run: a run elsewhere brings them back. */
  returns?: readonly string[] | undefined;
  /** Whether stopping the job also signals what the harness started. */
  stopDescendants?: boolean | undefined;
  /** Writes the launch files and builds the command line, once the network is known. */
  launch(context: AgentLaunchContext): AgentLaunch | Promise<AgentLaunch>;
}

/** One script: its command and working folder, or how it is confined. */
export type ScriptJob =
  | { confinement: "host"; command: readonly string[]; workingDirectory: string; environment: Record<string, string> }
  | ScriptConfinement;

/** The working folder of a running agent on another machine. */
export interface WorkingCopy {
  /** Brings the commits the run made so far into the folder here. */
  collect(): Promise<void>;
  /** Gives the run what the folder here now knows of origin, after a fetch or a push. */
  publish(): Promise<void>;
}

/** An environment to check: what the job's container is like, and the harness an agent run needs of its worker. */
export interface EnvironmentProbe {
  repositoryId: string;
  environment: "agent" | "script";
  harness: string | null;
  spec: PreflightRequestInput;
}

/** A worker that could run jobs of an environment, and what it offers of memory. */
export interface ProbeWorker {
  id: string;
  name: string;
  memory: { total: number; limit?: number | undefined } | undefined;
}

export interface ExecutionBackend {
  /** Sets up an agent run. Throws when it cannot be confined; nothing is then left running. */
  agent(job: AgentJob): Promise<PreparedExecution>;
  /** Sets up a script. Throws when it cannot be confined; it never falls back to a less confined launch. */
  script(job: ScriptJob): Promise<PreparedExecution>;
  /** Throws a `NoWorkerError` when no worker can take a run placed on one; a run placed here always can start. */
  assertWorker?(container: Pick<AgentContainer, "remote" | "image" | "resources">): void;
  /**
   * The worker that would take the job now, the limits it would run under there and the id of the image its engine selects for
   * it (null while it holds none; `pull: always` pulls first, any other policy fetches nothing); null when that is unknown or the
   * job does not run on a worker. `onWorker` asks that worker instead of the one the job would be placed on. Asking grants no lease and starts nothing.
   */
  imageOf?(job: ScriptJob, onWorker?: string): Promise<{ worker: string; image: string | null; limits: { memory?: number | undefined; cpus?: number | undefined } } | null>;
  /** The workers that could take the environment's jobs now; none without workers. Asking starts nothing. */
  probeWorkers?(probe: EnvironmentProbe): ProbeWorker[];
  /** Checks the environment on that worker, outside any job. Rejects when the worker cannot answer in time; never runs it here. */
  probe?(probe: EnvironmentProbe, workerId: string, signal?: AbortSignal): Promise<PreflightAnswer>;
  /** Remembers that the worker has no build of the image for its architecture, so a job is not placed there. */
  markUnbuilt?(workerId: string, image: string): void;
  /** The image id the worker's engine selects now for the probe's image (pulling first when the image says so); null when it cannot say. */
  probeImage?(probe: EnvironmentProbe, workerId: string, signal?: AbortSignal): Promise<string | null>;
  /** The run that works on a copy of this folder on another machine; undefined when there is none. */
  copyOf?(folder: string): WorkingCopy | undefined;
  /** Releases what the backend itself holds, once no job runs any more. */
  close?(): Promise<void>;
}
