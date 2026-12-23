// The worker's end of its connection: it dials the coordinator, proves its key, keeps its leases alive and dials again
// when the connection drops. It listens on nothing.

import { log } from "../log/logger";
import { newWorkerKey, signProof, type WorkerKey } from "./identity";
import { ConnectionLostError, Multiplexer, type MultiplexedStream } from "./multiplexer";
import { coordinatorMessageSchema, coordinatorUrl, loadSampleSchema, MISSED_HEARTBEATS, parseControl, WORKER_LOAD_INTERVAL_MS, WorkerProtocolError, type LoadSample, type CoordinatorMessage, type WorkerFacts, type WorkerMessage } from "./protocol";

const CONNECT_MS = 15_000;

/** The coordinator will not have this worker; dialling again would not help. */
export class WorkerRefusedError extends Error {
  constructor(readonly code: Extract<CoordinatorMessage, { type: "refused" }>["code"], reason: string, readonly version: string) {
    super(reason);
  }
}

interface Session {
  send(message: WorkerMessage): void;
  nonce: string;
  socket: WebSocket;
}

/** One connection up to its challenge; `receive` gets every later frame and `closed` its end. */
async function dial(address: string, on: { receive(message: CoordinatorMessage): void; binary(frame: Uint8Array): void; closed(reason: string): void }, signal?: AbortSignal): Promise<Session> {
  const socket = new WebSocket(coordinatorUrl(address));
  socket.binaryType = "arraybuffer";
  const { promise, resolve, reject } = Promise.withResolvers<Session>();
  const timer = setTimeout(() => { reject(new Error("the coordinator did not answer in time")); socket.close(); }, CONNECT_MS);
  const abort = () => { reject(new Error("interrupted")); socket.close(); };
  signal?.addEventListener("abort", abort, { once: true });
  let challenged = false;
  socket.onmessage = ({ data }) => {
    try {
      if (typeof data !== "string") return on.binary(new Uint8Array(data as ArrayBuffer));
      const message = parseControl(coordinatorMessageSchema, data);
      if (challenged) return on.receive(message);
      if (message.type !== "challenge") throw new WorkerProtocolError("the coordinator did not start with a challenge");
      challenged = true;
      resolve({ socket, nonce: message.nonce, send: (reply) => socket.send(JSON.stringify(reply)) });
    } catch (error) {
      log.warn("The coordinator's message could not be handled", { reason: error instanceof Error ? error.message : String(error) });
      socket.close(4002, "protocol error");
    }
  };
  socket.onclose = ({ reason }) => {
    reject(new Error(reason || "the coordinator could not be reached"));
    signal?.removeEventListener("abort", abort);
    on.closed(reason || "connection lost");
  };
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

/** Whether the coordinator answers as one: it opens a connection and closes it before the handshake. */
export async function probeCoordinator(coordinator: string): Promise<void> {
  const { socket } = await dial(coordinatorUrl(coordinator), { receive: () => undefined, binary: () => undefined, closed: () => undefined });
  socket.close();
}

export interface WorkerIdentity extends WorkerKey {
  coordinator: string;
  workerId: string;
}

/** Uses an enrollment token to register a new key; the private key never leaves this machine. */
export async function joinCoordinator(coordinator: string, token: string): Promise<WorkerIdentity> {
  const address = coordinatorUrl(coordinator);
  const key = newWorkerKey();
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  // The dial itself may fail first; its own rejection is the one reported.
  promise.catch(() => undefined);
  const session = await dial(address, {
    receive: (message) => {
      if (message.type === "joined") resolve(message.workerId);
      else if (message.type === "refused") reject(new WorkerRefusedError(message.code, message.reason, message.version));
    },
    binary: () => undefined,
    closed: (reason) => reject(new Error(`the coordinator closed the connection: ${reason}`)),
  });
  try {
    session.send({ type: "join", token, publicKey: key.publicKey, signature: signProof(key.privateKey, address, session.nonce, { join: { token } }) });
    return { ...key, coordinator: address, workerId: await promise };
  } finally {
    session.socket.close();
  }
}

/** A warning or an error of this worker, for the coordinator's log. */
export type WorkerLogLine = Omit<Extract<WorkerMessage, { type: "log" }>, "type">;

/** What the coordinator says when it welcomes this worker. */
export type Welcome = Pick<Extract<CoordinatorMessage, { type: "welcome" }>, "repositories">;

export interface WorkerClientOptions {
  identity: WorkerIdentity;
  facts: WorkerFacts;
  /** Told the coordinator's release at each connection. With it, another protocol version is waited out, not final. */
  onVersion?: ((version: string) => void) | undefined;
  /** A stream the coordinator opened. */
  onStream?: (stream: MultiplexedStream) => void;
  onConnected?: (welcome: Welcome) => void;
  /** The pauses between attempts to reconnect, the last one repeated. */
  retryMs?: readonly number[];
  /** Measures the machine for the load reports; without it none is sent. Returns null when it cannot measure. */
  loadSampler?: () => LoadSample | null | Promise<LoadSample | null>;
  /** The pause between load reports; never below `WORKER_LOAD_INTERVAL_MS`. */
  loadIntervalMs?: number;
  /** How long a job may fail to stop, from the first attempt, before the worker gives it up. */
  stopBudgetMs?: number;
  /** The pause before a failed stop is tried again. */
  stopRetryMs?: number;
  /** The least time between two log lines about the same job's failing stop. */
  stopLogPaceMs?: number;
}

interface Held {
  stop(): void | Promise<void>;
  /** The attempt under way. */
  stopping: Promise<void> | null;
  /** When a failed attempt is repeated. */
  retryAt: number | null;
  /** When the first attempt to stop it began. */
  since: number | null;
  /** When its failure was last logged. */
  loggedAt: number | null;
}

/** A job that could not be stopped is tried again after this. */
export const STOP_RETRY_MS = 5_000;

/** A job that cannot be stopped within this time from the first attempt is given up: the coordinator frees its slot. */
export const STOP_BUDGET_MS = 120_000;

/** The same job's failing stop is logged at most this often. */
export const STOP_LOG_PACE_MS = 60_000;

/** How many given-up leases are reported at each connection. */
const MAX_ABANDONED = 64;

/** How many log lines wait for a connection; older ones are dropped. */
const MAX_WAITING_LINES = 100;

const RETRY_MS = [1_000, 2_000, 5_000, 15_000, 30_000];

export class WorkerClient {
  readonly #options: WorkerClientOptions;
  readonly #held = new Map<string, Held>();
  #current: { session: Session; multiplexer: Multiplexer; welcomed: boolean } | null = null;
  /** Those who wait for a connection. */
  readonly #waiting = new Set<() => void>();
  #leaseMs = 0;
  /** Leases stopped before their job arrived: the coordinator counts them as ended, so a job that still comes is refused. */
  readonly #ended = new Set<string>();
  /** When the last renewal the coordinator confirmed was sent, on both clocks. */
  #renewed = { steady: performance.now(), wall: Date.now() };
  #draining = false;
  /** Those who wait until this worker drained and has no job left. */
  readonly #idle = new Set<() => void>();
  readonly #lines: WorkerLogLine[] = [];
  /** Leases of jobs this process gave up stopping: reported at every connection, so the coordinator never starts them again. */
  readonly #abandoned = new Set<string>();
  /** Jobs that ended while no connection could say so; said at the next one. */
  readonly #unreported = new Set<string>();

  constructor(options: WorkerClientOptions) {
    this.#options = options;
  }

  /** Takes a job under its lease. `stop` ends it, and resolves when nothing of it runs any more. */
  hold(leaseId: string, stop: Held["stop"]): void {
    if (this.#ended.has(leaseId)) throw new Error("the job was already stopped");
    this.#held.set(leaseId, { stop, stopping: null, retryAt: null, since: null, loggedAt: null });
  }

  /** The job ended by itself. */
  release(leaseId: string): void {
    if (!this.#held.delete(leaseId)) return;
    // A connection that already sent its hello hears it in order; otherwise the next hello and welcome carry it.
    if (this.#current) this.#current.session.send({ type: "released", leaseId });
    else this.#unreported.add(leaseId);
  }

  /** Opens a stream to the coordinator, waiting for a lost connection to return; rejects when `signal` aborts. */
  async open(label: string, signal: AbortSignal): Promise<MultiplexedStream> {
    for (;;) {
      signal.throwIfAborted();
      const connection = this.#current;
      if (connection?.welcomed) return connection.multiplexer.open(label);
      const { promise, resolve } = Promise.withResolvers<void>();
      const wake = () => resolve();
      this.#waiting.add(wake);
      signal.addEventListener("abort", wake, { once: true });
      await promise;
      this.#waiting.delete(wake);
      signal.removeEventListener("abort", wake);
    }
  }

  leases(): string[] {
    return [...this.#held.keys()];
  }

  /** Takes no new jobs, or takes them again; running ones finish. */
  drain(draining = true): void {
    this.#draining = draining;
  }

  /** Resolves once this worker drained and the coordinator has no job left for it, also none under way to it. */
  async idle(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const abort = () => reject(new Error("interrupted"));
    this.#idle.add(resolve);
    signal.addEventListener("abort", abort, { once: true });
    await promise.finally(() => { this.#idle.delete(resolve); signal.removeEventListener("abort", abort); });
  }

  /** Sends a line for the coordinator's log, now or when it is connected again. */
  report(line: WorkerLogLine): void {
    const last = this.#lines.at(-1);
    // While it waits, the same failure again and again says no more than once.
    if (last && last.message === line.message && last.details === line.details) return;
    this.#lines.push(line);
    if (this.#lines.length > MAX_WAITING_LINES) this.#lines.shift();
    this.#sendLines();
  }

  #sendLines(): void {
    if (this.#current?.welcomed) for (const line of this.#lines.splice(0)) this.#current.session.send({ type: "log", ...line });
  }

  #nowIdle(): void {
    if (this.#draining && this.#held.size === 0) for (const resolve of [...this.#idle]) resolve();
  }

  /** Stays connected until `signal` aborts; rejects with a `WorkerRefusedError` when the coordinator will not have this worker. */
  async run(signal: AbortSignal): Promise<void> {
    const pauses = this.#options.retryMs ?? RETRY_MS;
    const deadline = setInterval(() => { this.#giveUpExpired(); this.#retryStops(); }, Math.min(100, this.#options.stopRetryMs ?? 100));
    try {
      for (let attempt = 0; !signal.aborted; attempt += 1) {
        const welcomed = await this.#connect(signal).catch(async (error: unknown) => {
          if (error instanceof WorkerRefusedError) {
            if (error.code !== "protocol" || !this.#options.onVersion) throw error;
            // The coordinator was replaced, so nobody waits for the jobs of this worker any more.
            await Promise.all(this.leases().map((lease) => this.#stop(lease)));
            this.#options.onVersion(error.version);
            this.#nowIdle();
          }
          if (!signal.aborted) log.warn("The connection to the coordinator failed", { reason: error instanceof Error ? error.message : String(error) });
          return false;
        });
        if (welcomed) attempt = 0;
        if (signal.aborted) break;
        const pause = pauses[Math.min(attempt, pauses.length - 1)] ?? 1_000;
        // Spread the workers that lost the same coordinator.
        await interruptible(pause * (0.75 + Math.random() / 2), signal);
      }
    } finally {
      clearInterval(deadline);
      await Promise.all(this.leases().map((lease) => this.#stop(lease)));
    }
  }

  /** One connection, from dialling to its end; whether the coordinator welcomed this worker on it. */
  async #connect(signal: AbortSignal): Promise<boolean> {
    const { identity, facts } = this.#options;
    let welcomed = false;
    let refused: WorkerRefusedError | null = null;
    let silence: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let loadReport: ReturnType<typeof setInterval> | undefined;
    let limitSilence = (): void => undefined;
    const sent = new Map<number, { steady: number; wall: number; draining: boolean }>();
    const ended = Promise.withResolvers<void>();
    let multiplexer: Multiplexer | null = null;
    const session = await dial(identity.coordinator, {
      binary: (frame) => multiplexer?.receive(frame),
      closed: () => ended.resolve(),
      receive: (message) => {
        if (message.type === "refused") {
          refused = new WorkerRefusedError(message.code, message.reason, message.version);
          session.socket.close();
        } else if (message.type === "welcome") {
          welcomed = true;
          this.#leaseMs = message.leaseMs;
          this.#renewed = sent.get(-1)!;
          this.#settleAtWelcome(session, message.keep);
          let sequence = 0;
          limitSilence = () => {
            clearTimeout(silence);
            // A dead peer never completes the close, so the attempt ends without waiting for it.
            silence = setTimeout(() => { log.warn("The coordinator stopped answering"); ended.resolve(); session.socket.close(); }, message.heartbeatMs * MISSED_HEARTBEATS);
          };
          const beat = () => {
            sent.set(sequence, { ...clocks(), draining: this.#draining });
            session.send({ type: "heartbeat", sequence, draining: this.#draining });
            sequence += 1;
          };
          limitSilence();
          heartbeat = setInterval(beat, message.heartbeatMs);
          if (this.#current) this.#current.welcomed = true;
          if (this.#options.loadSampler) {
            const report = () => void this.#reportLoad(session);
            report();
            loadReport = setInterval(report, Math.max(WORKER_LOAD_INTERVAL_MS, this.#options.loadIntervalMs ?? 0));
          }
          for (const wake of [...this.#waiting]) wake();
          this.#sendLines();
          this.#options.onConnected?.({ repositories: message.repositories });
          if (this.#options.onVersion) this.#options.onVersion(message.version);
          else if (message.version !== facts.version) {
            log.warn("The coordinator runs another release, and this worker cannot follow it by itself: upgrade it with conveyor upgrade", { coordinator: message.version, worker: facts.version });
          }
        } else if (message.type === "renewed") {
          const at = sent.get(message.sequence);
          if (!at) throw new WorkerProtocolError("a renewal of a heartbeat that was not sent");
          this.#renewed = at;
          for (const key of sent.keys()) if (key <= message.sequence) sent.delete(key);
          limitSilence();
          // Once the coordinator knows that this worker drains, it gives it nothing more.
          if (at.draining && message.jobs === 0) this.#nowIdle();
        } else if (message.type === "stop") {
          if (this.#held.has(message.leaseId)) void this.#stop(message.leaseId);
          else {
            // Without an answer the coordinator would keep this worker's slot taken for a job that never came.
            this.#ended.add(message.leaseId);
            session.send({ type: "released", leaseId: message.leaseId });
          }
        }
      },
    }, signal);
    multiplexer = new Multiplexer({
      side: "worker",
      transport: { send: (frame) => session.socket.send(frame), buffered: () => session.socket.bufferedAmount },
      onStream: (stream) => (this.#options.onStream ? this.#options.onStream(stream) : stream.reset()),
    });
    this.#current = { session, multiplexer, welcomed: false };
    try {
      sent.set(-1, { ...clocks(), draining: this.#draining });
      session.send({
        type: "hello", workerId: identity.workerId, facts, draining: this.#draining, leases: [...this.leases(), ...this.#unreported].slice(0, 64), abandoned: [...this.#abandoned].slice(-MAX_ABANDONED),
        signature: signProof(identity.privateKey, identity.coordinator, session.nonce, { hello: { workerId: identity.workerId } }),
      });
      await ended.promise;
    } finally {
      clearTimeout(silence);
      clearInterval(heartbeat);
      clearInterval(loadReport);
      this.#current = null;
      multiplexer.close(new ConnectionLostError("the connection to the coordinator was lost"));
    }
    if (refused) throw refused;
    return welcomed;
  }

  /** Sends one load report on this connection; nothing when the machine cannot be measured. */
  async #reportLoad(session: Session): Promise<void> {
    try {
      const sample = await this.#options.loadSampler?.();
      // What the coordinator would refuse closes the connection, so it is not sent.
      const valid = loadSampleSchema.safeParse(sample);
      if (valid.success && this.#current?.session === session) session.send({ type: "load", ...valid.data });
    } catch (error) {
      log.warn("The machine's load could not be measured", { reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Past its part of the lease a job must not run any more: the coordinator may give it to another worker. The wall
   * clock counts too, because the steady one stands still while the machine sleeps.
   */
  #giveUpExpired(): void {
    if (this.#held.size === 0 || this.#leaseMs === 0) return;
    const silent = Math.max(performance.now() - this.#renewed.steady, Date.now() - this.#renewed.wall);
    if (silent < this.#leaseMs) return;
    for (const [lease, { stopping, retryAt }] of this.#held) {
      if (stopping || retryAt !== null) continue;
      log.warn("Stopping a job whose lease ended", { lease });
      void this.#stop(lease);
    }
  }

  #retryStops(): void {
    for (const [lease, { retryAt }] of this.#held) if (retryAt !== null && performance.now() >= retryAt) void this.#stop(lease);
  }

  /** Ends a job; a second call waits for the attempt that is under way. */
  #stop(leaseId: string): Promise<void> {
    const job = this.#held.get(leaseId);
    if (!job) return Promise.resolve();
    return (job.stopping ??= this.#end(leaseId, job).finally(() => { job.stopping = null; }));
  }

  async #end(leaseId: string, job: Held): Promise<void> {
    job.retryAt = null;
    job.since ??= performance.now();
    const budget = this.#options.stopBudgetMs ?? STOP_BUDGET_MS;
    const left = job.since + budget - performance.now();
    if (left <= 0) return this.#giveUp(leaseId);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // An attempt that never returns is cut off at the deadline; whatever it does later is not looked at.
      const attempt = (async () => job.stop())();
      attempt.catch(() => undefined);
      const timeout = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), left); });
      if ((await Promise.race([attempt.then(() => "stopped" as const), timeout])) === "late") return this.#giveUp(leaseId);
      this.release(leaseId);
    } catch (error) {
      // Still held and reported, so the coordinator never counts it as ended.
      const at = performance.now();
      job.retryAt = Math.min(at + (this.#options.stopRetryMs ?? STOP_RETRY_MS), job.since + budget);
      if (job.loggedAt === null || at - job.loggedAt >= (this.#options.stopLogPaceMs ?? STOP_LOG_PACE_MS)) {
        job.loggedAt = at;
        log.error("A job could not be stopped", { lease: leaseId }, error);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Sends the ends reached while offline, and stops the leases the coordinator no longer keeps. */
  #settleAtWelcome(session: { send: (message: { type: "released"; leaseId: string }) => void }, keep: string[]): void {
    for (const lease of [...this.#unreported]) session.send({ type: "released", leaseId: lease });
    this.#unreported.clear();
    for (const lease of this.leases()) if (!keep.includes(lease)) void this.#stop(lease);
  }

  /** The job cannot be stopped in time: the lease no longer holds a slot, and the coordinator is told it was lost. */
  #giveUp(leaseId: string): void {
    if (!this.#held.delete(leaseId)) return;
    this.#abandoned.add(leaseId);
    log.error("The worker gave up stopping a job", { lease: leaseId });
    this.#current?.session.send({ type: "lost", leaseId });
  }
}

const clocks = () => ({ steady: performance.now(), wall: Date.now() });

async function interruptible(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => resolve(), { once: true });
  await promise;
  clearTimeout(timer);
}
