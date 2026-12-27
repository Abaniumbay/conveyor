// The coordinator's end of every worker connection: the one endpoint workers dial, their handshake, presence and
// leases. It has its own listener, which serves nothing but this protocol.

import type { Server, ServerWebSocket } from "bun";

import type { JobOrigin, WorkerLease, WorkerPresence, Workers } from "../db/workers";
import { NoWorkerError } from "../execution/types";
import { log } from "../log/logger";
import { IMAGE_ID, imageAnswerSchema, PREFLIGHT, preflightAnswerSchema, type PreflightAnswer, type PreflightRequestInput } from "./job-protocol";
import { Incoming, say } from "./messages";
import { hashEnrollmentToken, newNonce, verifyProof } from "./identity";
import { ConnectionLostError, Multiplexer, type MultiplexedStream } from "./multiplexer";
import { RunRoutes, type Route } from "./run-routes";
import { MISSED_HEARTBEATS, parseControl, WORKER_PATH, WORKER_PROTOCOL_VERSION, WorkerProtocolError, workerMessageSchema, type CoordinatorMessage, type WorkerMessage } from "./protocol";
import { selectWorkers, slotsOf, type Candidate, type MachineSettings, type WorkerNeeds } from "./selection";

/** A connection that has not proven a key within this time is closed. */
const HANDSHAKE_MS = 10_000;
/** Hosts a worker on the coordinator's machine dials a loopback listener by. */
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const WILDCARD_HOSTS = ["0.0.0.0", "::", "[::]"];
/** The listen address may carry an IPv6 host without its brackets. */
const bracketed = (host: string): string => (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);
/** Connections that have not proven a key yet, at once. */
const MAX_UNPROVEN = 32;
const MAX_FRAME_BYTES = 128 * 1024;
/** How many log lines of one worker are taken in a minute; it could send any number. */
const MAX_LOG_LINES = 60;
/** The worker gives its jobs up after this part of the lease, so they have stopped before the coordinator lets them go. */
const WORKER_SHARE = 0.8;

export interface WorkerCoordinatorOptions {
  workers: Workers;
  /** The address workers dial; a worker's proof covers its host. */
  url: string;
  heartbeatMs: number;
  /** How long a silent worker keeps its jobs. */
  leaseMs: number;
  /** What the operator allows on each worker, by name; a worker that is not named has no limits and takes no public repository. */
  machines: Readonly<Record<string, MachineSettings>>;
  /** The repositories that are configured: a worker keeps the caches of these and drops the others. */
  repositories: () => Iterable<string>;
  visibility: (repositoryId: string) => WorkerNeeds["repository"]["visibility"];
  /** The release of this process, which every worker follows. */
  version: string;
  /** Where an operator's promotion put an item among the promoted ones (1 is first); null when it is not promoted. Read each time it matters. */
  promotion?: (itemId: string) => number | null;
  /** Whether a worker has a confirmed environment problem that a job like this one needs: such a worker is passed over while another one fits. */
  /** Whether the job would meet an open environment problem on the worker; a text names the problems. */
  avoids?: (workerId: string, request: JobRequest) => boolean | string;
}

interface Connection {
  nonce: string;
  worker: { id: string; name: string } | null;
  multiplexer: Multiplexer;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The log lines taken since `since`. */
  logged: { since: number; lines: number };
}

type Socket = ServerWebSocket<Connection>;

/** A job that was refused for want of a free slot and has not been given one since. */
interface Waiter {
  request: JobRequest;
  /** On the monotonic clock. */
  asked: number;
}

/** How long a worker may take to prepare an image and say which one it selected: a pull can be long. */
const IMAGE_ASK_MS = 10 * 60_000;

/** A waiter that has not asked again for this long is gone: its step looks again every minute and when a job ends. */
const WAITER_MS = 150_000;

export interface JobRequest extends Omit<WorkerNeeds, "repository"> {
  id: string;
  origin: JobOrigin;
  /** What the job's services ask for beside the job's own container: the worker holds both, but only the container gets the job's limits. */
  services?: { memory?: number | undefined; cpus?: number | undefined; /** Their names: a service that failed its readiness on a worker is a problem for the jobs that use it. */ names?: readonly string[] | undefined } | undefined;
}

const sum = (own: number | undefined, services: number | undefined) => (own === undefined && services === undefined ? undefined : (own ?? 0) + (services ?? 0));

/** The limits a job runs under on a machine: what it asked for, else the machine's own (a machine that does not report an amount cannot hold a container to it). */
const limitsOf = (needs: { memory?: number | undefined; cpus?: number | undefined }, facts: Candidate["facts"], machine: Candidate["machine"]): WorkerJob["limits"] => ({
  memory: needs.memory ?? (facts.memory === undefined ? undefined : machine?.memory),
  cpus: needs.cpus ?? (facts.cpus === undefined ? undefined : machine?.cpus),
});

/** A job a worker holds, from its grant until nothing of it runs there any more. */
export interface WorkerJob {
  /** The worker's name. */
  readonly worker: string;
  /** The worker's id: its name may be reused later. */
  readonly workerId: string;
  readonly lease: string;
  /** What its container gets at most: what the job asked for, else what the operator allows a job there. */
  readonly limits: { memory?: number | undefined; cpus?: number | undefined };
  connected(): boolean;
  /** Opens a stream to the worker, waiting for a lost connection to return; rejects once the job ended there. */
  open(label: string): Promise<MultiplexedStream>;
  /** How it ended: the worker said so, or it was silent for the whole lease. */
  readonly ended: Promise<"released" | "lost">;
  /** Remembers, until the worker connects again, that neither it nor the image has these commands. */
  lacks(image: string, commands: readonly string[]): void;
  /** Remembers, until the worker connects again, that a pull of the image failed because it has no build for its architecture. */
  unbuilt(image: string): void;
  /** Lets the job reach these endpoints of its run from its worker; they close with the job at the latest. */
  routes(sockets: Partial<Record<Route, string>>): () => void;
  /** Tells the worker to end it, at once or when it connects again. */
  stop(): void;
}

interface Running {
  workerId: string;
  ended: { promise: Promise<"released" | "lost">; resolve(outcome: "released" | "lost"): void };
  over: boolean;
  wanted: boolean;
  /** What the job asked for; it holds this until its lease ends. */
  asked: { memory: number; cpus: number };
  /** Called when the worker connected again or the job ended. */
  changed: Set<() => void>;
}

/** What a worker may take beyond a check's own limit to answer. */
const PREFLIGHT_SLACK_MS = 15_000;

export class WorkerCoordinator {
  readonly #options: WorkerCoordinatorOptions;
  readonly #connected = new Map<string, Socket>();
  /** The jobs this process gave out, by lease. */
  readonly #running = new Map<string, Running>();
  readonly #routes = new RunRoutes();
  /** The commands a connected worker said that neither it nor an image has. */
  readonly #lacks = new Map<string, Map<string, ReadonlySet<string>>>();
  /** The images whose pull failed on a connected worker for want of a build for its architecture. */
  readonly #unbuilt = new Map<string, Set<string>>();
  /** When each worker was last heard, on a clock that never jumps. One that was not heard yet counts from the start of the service. */
  readonly #heard = new Map<string, number>();
  readonly #started = performance.now();
  /** The jobs refused for want of a slot, by job: a promoted one among them is served before a job that was not promoted. */
  readonly #waiting = new Map<string, Waiter>();
  readonly #sweep: ReturnType<typeof setInterval>;
  #unproven = 0;
  #server: Server<Connection> | null = null;
  /** The addresses a worker dials on the listener itself; a proof for one of them is as good as one for the public address. */
  #direct: string[] = [];

  constructor(options: WorkerCoordinatorOptions) {
    this.#options = options;
    // Nothing is connected yet, whatever the last process recorded.
    for (const worker of options.workers.list()) options.workers.setPresence(worker.id, "lost");
    this.#sweep = setInterval(() => this.#expireLeases(), Math.max(10, Math.min(options.heartbeatMs, options.leaseMs / 4)));
  }

  /** Opens the listener; it answers 404 to everything but the worker path. */
  listen(address: { hostname: string; port: number }): { url: string } {
    const server = Bun.serve<Connection>({
      ...address,
      fetch: (request, server) => {
        if (new URL(request.url).pathname !== WORKER_PATH) return new Response(null, { status: 404 });
        if (this.#unproven >= MAX_UNPROVEN) return new Response(null, { status: 503 });
        const data = { nonce: newNonce(), worker: null, timer: undefined, logged: { since: 0, lines: 0 } } as unknown as Connection;
        return server.upgrade(request, { data }) ? undefined : new Response(null, { status: 426 });
      },
      websocket: {
        maxPayloadLength: MAX_FRAME_BYTES,
        // Heartbeats keep the connection alive; the silence limit below ends a dead one.
        idleTimeout: 0,
        open: (socket) => this.#open(socket),
        message: (socket, frame) => this.#receive(socket, frame),
        drain: (socket) => socket.data.multiplexer.pump(),
        close: (socket) => this.#closed(socket),
      },
    });
    this.#server = server;
    const host = bracketed(address.hostname);
    const hosts = LOOPBACK_HOSTS.includes(host) || WILDCARD_HOSTS.includes(host) ? LOOPBACK_HOSTS : [host];
    this.#direct = hosts.map((host) => `ws://${host}:${server.port}${WORKER_PATH}`);
    return { url: server.url.href };
  }

  /** Whether the worker can be given a job now. */
  accepts(workerId: string): boolean {
    const worker = this.#connected.has(workerId) ? this.#options.workers.get(workerId) : null;
    if (worker?.presence !== "connected" || worker.drainedAt || !worker.facts) return false;
    return this.#options.workers.activeLeases(workerId).length < slotsOf({ facts: worker.facts, machine: this.#machine(worker.name) });
  }

  /** Records that the worker runs the job, before it is told to; null when it cannot take it or the job is active elsewhere. */
  grant(workerId: string, jobId: string, origin: JobOrigin | null = null): WorkerLease | null {
    const lease = this.accepts(workerId) ? this.#options.workers.grantLease(workerId, jobId, origin) : null;
    if (lease) this.#running.set(lease.id, { workerId, ended: Promise.withResolvers(), over: false, wanted: true, asked: { memory: 0, cpus: 0 }, changed: new Set() });
    return lease;
  }

  #machine(name: string): MachineSettings | undefined {
    return Object.hasOwn(this.#options.machines, name) ? this.#options.machines[name] : undefined;
  }

  /** What the jobs this process gave the worker asked for. */
  #held(workerId: string): { memory: number; cpus: number } {
    const held = { memory: 0, cpus: 0 };
    for (const running of this.#running.values()) {
      if (running.workerId !== workerId) continue;
      held.memory += running.asked.memory;
      held.cpus += running.asked.cpus;
    }
    return held;
  }

  /** Throws the `NoWorkerError` that `take` would. */
  check(request: JobRequest): void {
    this.#place(request);
  }

  /**
   * The worker the job may take now. A job refused for want of a slot waits, and a slot a promoted job waits for is kept
   * for it.
   */
  #place(request: JobRequest, wait = true): { worker: Candidate; name: string } {
    let chosen: { worker: Candidate; name: string; ranked: Candidate[]; names: Map<string, string> };
    try {
      chosen = this.#choose(request);
    } catch (error) {
      if (error instanceof NoWorkerError && error.message === "every worker that fits is busy") throw wait ? this.#wait(request) : error;
      throw error;
    }
    const { ranked } = chosen;
    // Decide on every worker that fits: each promoted waiter ahead takes the least preferred slot it fits, and the job
    // takes the best worker that still has a slot left.
    const free = new Map(ranked.map((worker) => [worker.id, slotsOf({ facts: worker.facts, machine: worker.machine }) - this.#options.workers.activeLeases(worker.id).length]));
    for (const waiter of this.#waitersAhead(request)) {
      const needs = this.#needs(waiter);
      // A waiter does not use a slot of a worker whose open problem it needs: that slot stays for a job that can run there.
      const avoids = this.#options.avoids;
      const barred = (worker: Candidate) => avoids !== undefined && !waiter.id.startsWith("environment-check:") && Boolean(avoids(worker.id, waiter));
      const taken = [...ranked].reverse().find((worker) => (free.get(worker.id) ?? 0) > 0 && !barred(worker) && "workers" in selectWorkers([worker], needs));
      if (taken) free.set(taken.id, free.get(taken.id)! - 1);
    }
    const left = ranked.find((worker) => (free.get(worker.id) ?? 0) > 0);
    if (!left) throw wait ? this.#wait(request) : new NoWorkerError("every worker that fits is busy");
    return { worker: left, name: chosen.names.get(left.id)! };
  }

  /** The connected workers as the choice sees them, with their names. */
  #candidates(repositoryId: string): { candidates: Candidate[]; names: Map<string, string> } {
    const { workers } = this.#options;
    const names = new Map<string, string>();
    const candidates = workers.list().flatMap(({ id: workerId, name, presence, drainedAt, facts }): Candidate[] => {
      if (!facts || !this.#connected.has(workerId)) return [];
      names.set(workerId, name);
      return [{ id: workerId, facts, machine: this.#machine(name), jobs: workers.activeLeases(workerId).length, held: this.#held(workerId), draining: presence === "draining" || drainedAt !== null, knowsRepository: workers.hasRun(workerId, repositoryId), lacks: (image) => this.#lacks.get(workerId)?.get(image), unbuilt: (image) => this.#unbuilt.get(workerId)?.has(image) ?? false }];
    });
    return { candidates, names };
  }

  #needs({ origin, services, id: _id, ...own }: JobRequest): WorkerNeeds {
    const { repositoryId } = origin;
    return { ...own, memory: sum(own.memory, services?.memory), cpus: sum(own.cpus, services?.cpus), repository: { id: repositoryId, visibility: this.#options.visibility(repositoryId) } };
  }

  /** The best worker that fits; throws a `NoWorkerError` with what is missing when none does. */
  #choose(request: JobRequest): { worker: Candidate; name: string; ranked: Candidate[]; names: Map<string, string> } {
    const { id, origin } = request;
    const { workers } = this.#options;
    const holder = workers.activeLeases().find((lease) => lease.jobId === id) ?? workers.unconfirmedHolder(id);
    if (holder) throw new NoWorkerError(`an earlier attempt has not ended yet on worker ${workers.get(holder.workerId)?.name ?? holder.workerId}`, true);
    const found = this.#candidates(origin.repositoryId);
    const { names } = found;
    let { candidates } = found;
    // A check itself goes where it is asked to; a job goes only to a worker free of the problems it needs, however busy it is: it
    // never starts where it would fail, and waits (as for a busy worker) when no such worker fits right now.
    const avoids = this.#options.avoids;
    if (avoids && !id.startsWith("environment-check:")) {
      const clear = candidates.filter((candidate) => !avoids(candidate.id, request));
      if ("workers" in selectWorkers(clear, this.#needs(request))) candidates = clear;
      else if ("workers" in selectWorkers(candidates, this.#needs(request))) {
        // The wait names the prerequisites, so the item shows what to fix, and ends when a check passes them.
        const named = [...new Set(candidates.flatMap((candidate) => { const why = avoids(candidate.id, request); return typeof why === "string" ? [why] : []; }))].join("; ");
        throw this.#wait(request, "every worker that fits has an open environment problem this job needs", named || "an open environment problem");
      }
    }
    const selection = selectWorkers(candidates, this.#needs(request));
    if ("reason" in selection) throw new NoWorkerError(selection.reason);
    const [worker] = selection.workers as [Candidate];
    return { worker, name: names.get(worker.id)!, ranked: selection.workers as Candidate[], names };
  }

  /** Where the job's item stands among the promoted ones; null when it is not promoted. */
  #promotionOf(request: JobRequest): number | null {
    return this.#options.promotion?.(request.origin.itemId) ?? null;
  }

  /**
   * The waiting jobs of other items that come before this one: promoted ones, the one promoted first before the others.
   * Which of them a worker fits is left to the caller: a job a worker does not fit could not use its slot.
   */
  #waitersAhead(request: JobRequest): JobRequest[] {
    const own = this.#promotionOf(request);
    const now = performance.now();
    const ahead: JobRequest[] = [];
    for (const [id, waiter] of this.#waiting) {
      if (now - waiter.asked > WAITER_MS) { this.#waiting.delete(id); continue; }
      if (id === request.id || waiter.request.origin.itemId === request.origin.itemId) continue;
      const theirs = this.#promotionOf(waiter.request);
      if (theirs === null || (own !== null && own <= theirs)) continue;
      ahead.push(waiter.request);
    }
    return ahead.sort((x, y) => this.#promotionOf(x)! - this.#promotionOf(y)!);
  }

  /** Remembers that the job waits for a slot and returns what to throw. */
  #wait(request: JobRequest, reason = "every worker that fits is busy", environment?: string): NoWorkerError {
    this.#waiting.set(request.id, { request, asked: performance.now() });
    return new NoWorkerError(reason, false, environment);
  }

  /** Gives a job to the best worker that fits; throws a `NoWorkerError` with what is missing when none does. */
  take(request: JobRequest): WorkerJob {
    const { id, origin, services, ...needs } = request;
    const { worker: { id: workerId, facts, machine }, name } = this.#place(request);
    const lease = this.grant(workerId, id, origin);
    if (!lease) throw this.#wait(request);
    this.#waiting.delete(id);
    // Only what the job asked for is held, its services' included, not the limit it gets by default.
    this.#running.get(lease.id)!.asked = { memory: sum(needs.memory, services?.memory) ?? 0, cpus: sum(needs.cpus, services?.cpus) ?? 0 };
    return this.#job(lease, name, limitsOf(needs, facts, machine));
  }

  #job(lease: WorkerLease, worker: string, limits: WorkerJob["limits"]): WorkerJob {
    const running = this.#running.get(lease.id)!;
    return {
      worker,
      workerId: lease.workerId,
      lease: lease.id,
      limits,
      ended: running.ended.promise,
      connected: () => this.#connected.has(lease.workerId),
      lacks: (image, commands) => {
        const images = this.#lacks.get(lease.workerId) ?? new Map<string, ReadonlySet<string>>();
        this.#lacks.set(lease.workerId, images.set(image, new Set([...images.get(image) ?? [], ...commands])));
      },
      unbuilt: (image) => {
        const images = this.#unbuilt.get(lease.workerId) ?? new Set<string>();
        this.#unbuilt.set(lease.workerId, images.add(image));
      },
      routes: (sockets) => {
        if (running.over) throw new Error(`worker ${worker} no longer runs the job`);
        const close = this.#routes.open(lease.jobId, lease.workerId, sockets);
        void running.ended.promise.then(close);
        return close;
      },
      open: async (label) => {
        for (;;) {
          if (running.over) throw new Error(`worker ${worker} no longer runs the job`);
          const stream = this.open(lease.workerId, label);
          if (stream) return stream;
          const { promise, resolve } = Promise.withResolvers<void>();
          running.changed.add(resolve);
          await promise;
          running.changed.delete(resolve);
        }
      },
      stop: () => {
        running.wanted = false;
        const socket = this.#connected.get(lease.workerId);
        if (socket && !running.over) this.#send(socket, { type: "stop", leaseId: lease.id });
      },
    };
  }

  /** Creates a single-use token for a new worker; null when a worker already has the name. */
  enroll(name: string, tokenHash: string, ttlMs: number): { url: string; expiresAt: string } | null {
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    return this.#options.workers.createEnrollment(name, tokenHash, expiresAt) ? { url: this.#options.url, expiresAt } : null;
  }

  /** Opens a stream to a connected worker; null when it is not connected. */
  open(workerId: string, label: string): MultiplexedStream | null {
    return this.#connected.get(workerId)?.data.multiplexer.open(label) ?? null;
  }

  /**
   * The worker `take` would place the job on now, the limits it would run under there, and the id of the image that worker's
   * engine selects for the job (null when it holds none under a pull policy that does not pull), asked outside any job: no lease
   * is granted and nothing waits. Null when no worker has a free slot or the worker does not answer in time (a worker that
   * predates the question resets the stream).
   */
  async imageFor(request: JobRequest, image: { reference: string; pull?: "missing" | "always" | undefined; platform?: string | undefined }, signal?: AbortSignal, onWorker?: string): Promise<{ worker: string; image: string | null; limits: WorkerJob["limits"] } | null> {
    let worker: string;
    let limits: WorkerJob["limits"];
    try {
      const placed = onWorker === undefined ? this.#place(request, false).worker : this.#candidates(request.origin.repositoryId).candidates.find((candidate) => candidate.id === onWorker);
      if (!placed) return null;
      worker = placed.id;
      const { id: _id, origin: _origin, services: _services, ...needs } = request;
      limits = limitsOf(needs, placed.facts, placed.machine);
    } catch (error) {
      if (error instanceof NoWorkerError) return null;
      throw error;
    }
    const stream = this.open(worker, IMAGE_ID);
    if (!stream) return null;
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => late.resolve(undefined), IMAGE_ASK_MS);
    const aborted = () => late.resolve(undefined);
    signal?.addEventListener("abort", aborted, { once: true });
    try {
      const exchange = (async () => {
        await say(stream, { reference: image.reference, ...(image.pull ? { pull: image.pull } : {}), ...(image.platform ? { platform: image.platform } : {}) });
        await stream.end();
        return (await new Incoming(stream).line(imageAnswerSchema)).id;
      })();
      exchange.catch(() => undefined);
      const id = await Promise.race([exchange, late.promise]);
      return id === undefined ? null : { worker, image: id, limits };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      stream.reset();
    }
  }

  /** The connected workers that could take a job like this one with nothing else running (the memory and CPUs the others hold do not count), with what each offers of memory. */
  eligibleWorkers(request: JobRequest): { id: string; name: string; memory: { total: number; limit?: number | undefined } | undefined }[] {
    const { candidates, names } = this.#candidates(request.origin.repositoryId);
    const needs = this.#needs(request);
    return candidates.filter((candidate) => "workers" in selectWorkers([{ ...candidate, held: { memory: 0, cpus: 0 } }], needs)).map((candidate) => ({
      id: candidate.id, name: names.get(candidate.id)!,
      memory: candidate.facts.memory === undefined ? undefined : { total: candidate.facts.memory, limit: candidate.machine?.memory },
    }));
  }

  /** Remembers that a pull of the image failed on the worker for want of a build for its architecture, so the choice skips it. */
  markUnbuilt(workerId: string, image: string): void {
    const images = this.#unbuilt.get(workerId) ?? new Set<string>();
    this.#unbuilt.set(workerId, images.add(image));
  }

  /**
   * Has a connected worker check an environment, outside any job: no lease is granted. Rejects when the worker is not connected, does not
   * answer within the limit (plus a little for the answer to arrive), or predates the question and resets the stream.
   */
  async preflight(workerId: string, spec: PreflightRequestInput, signal?: AbortSignal): Promise<PreflightAnswer> {
    const stream = this.open(workerId, PREFLIGHT);
    if (!stream) throw new Error("the worker is not connected");
    const late = Promise.withResolvers<never>();
    const timer = setTimeout(() => late.reject(new Error("the worker did not answer within the time limit")), (spec.timeoutMs ?? 0) + PREFLIGHT_SLACK_MS);
    const aborted = () => late.reject(new Error("the check was interrupted"));
    signal?.addEventListener("abort", aborted, { once: true });
    try {
      const exchange = (async () => {
        await say(stream, spec);
        await stream.end();
        return new Incoming(stream).line(preflightAnswerSchema);
      })();
      exchange.catch(() => undefined);
      late.promise.catch(() => undefined);
      return await Promise.race([exchange, late.promise]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      stream.reset();
    }
  }

  /** Revokes a worker and ends its connection at once; false when there is no such worker. */
  revoke(workerId: string): boolean {
    if (!this.#options.workers.revoke(workerId)) return false;
    const socket = this.#connected.get(workerId);
    // Nothing it still sends counts, such as a heartbeat that crosses the close.
    this.#connected.delete(workerId);
    if (socket) this.#refuse(socket, "revoked", "this worker was revoked on the coordinator");
    this.#options.workers.setPresence(workerId, "lost");
    return true;
  }

  async close(): Promise<void> {
    clearInterval(this.#sweep);
    // Recorded now: the store may be closed before the sockets report their end.
    for (const [workerId, socket] of [...this.#connected]) {
      this.#connected.delete(workerId);
      this.#options.workers.setPresence(workerId, "lost");
      socket.close(1001, "the coordinator is stopping");
    }
    await this.#server?.stop(true);
  }

  #open(socket: Socket): void {
    this.#unproven += 1;
    socket.data.multiplexer = new Multiplexer({
      side: "coordinator",
      transport: { send: (frame) => { socket.send(frame); }, buffered: () => socket.getBufferedAmount() },
      onStream: (stream) => {
        const worker = socket.data.worker;
        if (worker) void this.#routes.serve(worker.id, stream);
        else stream.reset();
      },
    });
    this.#limitSilence(socket, HANDSHAKE_MS);
    this.#send(socket, { type: "challenge", nonce: socket.data.nonce });
  }

  #receive(socket: Socket, frame: string | Buffer): void {
    try {
      if (typeof frame !== "string") {
        if (!socket.data.worker) throw new WorkerProtocolError("stream data before the handshake");
        return socket.data.multiplexer.receive(frame);
      }
      this.#checkProtocol(socket, frame);
      this.#handle(socket, parseControl(workerMessageSchema, frame));
    } catch (error) {
      if (!(error instanceof WorkerProtocolError)) log.error("A worker's message could not be handled", { worker: socket.data.worker?.name }, error);
      else log.warn("A worker broke the protocol", { worker: socket.data.worker?.name, reason: error.message });
      socket.close(1002, error instanceof WorkerProtocolError ? error.message : "internal error");
    }
  }

  /** A worker of another protocol version is told what to upgrade, even when the rest of its message cannot be read. */
  #checkProtocol(socket: Socket, frame: string): void {
    if (socket.data.worker) return;
    let theirs: unknown;
    try {
      theirs = (JSON.parse(frame) as { facts?: { protocol?: unknown } } | null)?.facts?.protocol;
    } catch {
      return;
    }
    if (typeof theirs !== "number" || theirs === WORKER_PROTOCOL_VERSION) return;
    const upgrade = theirs < WORKER_PROTOCOL_VERSION ? "upgrade Conveyor on the worker" : "upgrade Conveyor on the coordinator";
    this.#refuse(socket, "protocol", `the worker speaks protocol ${theirs} and the coordinator ${WORKER_PROTOCOL_VERSION}: ${upgrade}`);
    throw new WorkerProtocolError("incompatible protocol version");
  }

  #handle(socket: Socket, message: WorkerMessage): void {
    const worker = socket.data.worker;
    if (message.type === "join" || message.type === "hello") {
      if (worker) throw new WorkerProtocolError("a second handshake");
      return message.type === "join" ? this.#join(socket, message) : this.#hello(socket, message);
    }
    if (!worker) throw new WorkerProtocolError("a message before the handshake");
    // A connection that was replaced or revoked may still deliver what it had sent.
    if (this.#connected.get(worker.id) !== socket) return;
    this.#hear(socket, worker.id);
    if (message.type === "released") this.#endLease(worker.id, message.leaseId, "released");
    else if (message.type === "lost") this.#endLease(worker.id, message.leaseId, "lost", true);
    else if (message.type === "log") this.#log(socket, worker.name, message);
    else if (message.type === "load") {
      const { type: _type, ...sample } = message;
      this.#options.workers.recordLoad(worker.id, sample, new Date().toISOString());
    }
    else {
      this.#options.workers.setPresence(worker.id, message.draining ? "draining" : "connected");
      this.#send(socket, { type: "renewed", sequence: message.sequence, jobs: this.#options.workers.activeLeases(worker.id).length });
    }
  }

  #log(socket: Socket, worker: string, { level, at, message, details }: Extract<WorkerMessage, { type: "log" }>): void {
    const { logged } = socket.data;
    if (performance.now() - logged.since > 60_000) Object.assign(logged, { since: performance.now(), lines: 0 });
    logged.lines += 1;
    if (logged.lines <= MAX_LOG_LINES) log[level](`On a worker: ${message}`, { worker, at, ...(details ? { details } : {}) });
    else if (logged.lines === MAX_LOG_LINES + 1) log.warn("A worker logs too much: its next lines are dropped for a minute", { worker });
  }

  /** Whether the proof covers the public address or the listener's own: no other host, port included, is accepted. */
  #proves(check: (coordinator: string) => boolean): boolean {
    return [this.#options.url, ...this.#direct].some(check);
  }

  #join(socket: Socket, message: Extract<WorkerMessage, { type: "join" }>): void {
    const proven = this.#proves((coordinator) => verifyProof(message.publicKey, message.signature, coordinator, socket.data.nonce, { join: { token: message.token } }));
    if (!proven) return this.#refuse(socket, "identity", "the signature of the join could not be verified for this coordinator's address: dial the address `conveyor worker enroll` printed or the local `ws://` form of `workers.listen`");
    const worker = this.#options.workers.join(hashEnrollmentToken(message.token), message.publicKey);
    if (!worker) return this.#refuse(socket, "token", "the enrollment token is unknown, expired or already used: create a new one with `conveyor worker enroll`");
    log.info("A worker joined", { worker: worker.name });
    this.#send(socket, { type: "joined", workerId: worker.id });
    socket.close(1000, "joined");
  }

  #hello(socket: Socket, message: Extract<WorkerMessage, { type: "hello" }>): void {
    const { workers, heartbeatMs, leaseMs, version } = this.#options;
    const worker = workers.get(message.workerId);
    // An unknown worker and a wrong key get the same answer.
    if (!worker || !this.#proves((coordinator) => verifyProof(worker.publicKey, message.signature, coordinator, socket.data.nonce, { hello: { workerId: message.workerId } }))) {
      return this.#refuse(socket, "identity", "the coordinator does not know this worker's key");
    }
    if (worker.revokedAt) return this.#refuse(socket, "revoked", "this worker was revoked on the coordinator");
    // A worker that reconnects before its old connection was noticed as dead takes over from it.
    const previous = this.#connected.get(worker.id);
    this.#expireLeases();
    socket.data.worker = { id: worker.id, name: worker.name };
    this.#unproven -= 1;
    this.#connected.set(worker.id, socket);
    this.#lacks.delete(worker.id);
    this.#unbuilt.delete(worker.id);
    previous?.close(1008, "the worker connected again");
    const active = new Set(workers.activeLeases(worker.id).map((lease) => lease.id));
    // A job of the coordinator's last process has nobody waiting for it: the worker ends it and says so.
    const keep = message.leases.filter((lease) => active.has(lease) && this.#running.get(lease)?.wanted);
    // The jobs it still gives up are not known to have stopped; a process that does not report them removed what it started.
    workers.confirmStopped(worker.id, message.abandoned);
    // A job the coordinator gave it that it no longer runs died with the worker's last process, or was given up.
    for (const lease of active) if (!message.leases.includes(lease)) this.#endLease(worker.id, lease, "lost", message.abandoned.includes(lease));
    this.#hear(socket, worker.id);
    this.#setPresence(worker, message.draining ? "draining" : "connected", message.facts);
    this.#send(socket, { type: "welcome", version, heartbeatMs, leaseMs: Math.floor(leaseMs * WORKER_SHARE), keep, repositories: [...this.#options.repositories()] });
    for (const running of this.#running.values()) if (running.workerId === worker.id) for (const wake of [...running.changed]) wake();
  }

  #setPresence(worker: { id: string; name: string }, presence: WorkerPresence, facts?: Parameters<Workers["setPresence"]>[2]): void {
    this.#options.workers.setPresence(worker.id, presence, facts);
    log.info("A worker's connection changed", { worker: worker.name, presence });
  }

  #hear(socket: Socket, workerId: string): void {
    this.#heard.set(workerId, performance.now());
    this.#limitSilence(socket, this.#options.heartbeatMs * MISSED_HEARTBEATS);
  }

  #limitSilence(socket: Socket, limitMs: number): void {
    clearTimeout(socket.data.timer);
    // A dead peer never answers a close, so the connection is dropped.
    socket.data.timer = setTimeout(() => socket.terminate(), limitMs);
  }

  #closed(socket: Socket): void {
    clearTimeout(socket.data.timer);
    socket.data.multiplexer.close(new ConnectionLostError("the worker's connection was lost"));
    const worker = socket.data.worker;
    if (!worker) {
      this.#unproven -= 1;
      return;
    }
    if (this.#connected.get(worker.id) !== socket) return;
    this.#connected.delete(worker.id);
    this.#setPresence(worker, "lost");
  }

  /** Ends the leases of workers that have been silent for the whole lease; by then they stopped the jobs themselves. */
  #expireLeases(): void {
    for (const lease of this.#options.workers.activeLeases()) {
      if (performance.now() - (this.#heard.get(lease.workerId) ?? this.#started) < this.#options.leaseMs) continue;
      if (this.#endLease(lease.workerId, lease.id, "lost")) log.warn("A worker's job was lost", { worker: this.#options.workers.get(lease.workerId)?.name, job: lease.jobId });
    }
  }

  #endLease(workerId: string, leaseId: string, outcome: "released" | "lost", unconfirmed = false): boolean {
    const ended = this.#options.workers.endLease(workerId, leaseId, outcome, unconfirmed);
    const running = ended ? this.#running.get(leaseId) : undefined;
    if (running) {
      this.#running.delete(leaseId);
      running.over = true;
      running.ended.resolve(outcome);
      for (const wake of [...running.changed]) wake();
    }
    return ended;
  }

  #refuse(socket: Socket, code: Extract<CoordinatorMessage, { type: "refused" }>["code"], reason: string): void {
    this.#send(socket, { type: "refused", code, reason, version: this.#options.version });
    socket.close(1008, code);
  }

  #send(socket: Socket, message: CoordinatorMessage): void {
    socket.data.multiplexer.control(message);
  }
}
