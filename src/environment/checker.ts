// Checks the environments of the configured repositories on the workers that run their jobs, and records what it finds. A check that
// cannot conclude (a worker that does not answer, a time limit) is inconclusive: it opens and resolves nothing.

import type { ConveyorConfig } from "../config/load";
import type { CheckResult, EnvironmentChecks, EnvironmentKind, PrerequisiteOutcome } from "../db/environment-checks";
import type { EnvironmentProbe, ExecutionBackend, ProbeWorker } from "../execution/types";
import { log } from "../log/logger";
import type { PreflightAnswer } from "../worker/job-protocol";
import { evaluateBuiltIns, evaluateRequirements, redact, resultOf } from "./evaluate";
import type { LoginState } from "../core/plugins";
import { checkDue, CHECK_TIME_LIMIT_MS } from "./schedule";
import { environmentTargets, type EnvironmentTarget } from "./targets";

export interface CheckerOptions {
  config: () => ConveyorConfig;
  checks: () => EnvironmentChecks;
  execution: ExecutionBackend;
  /** How long a check may take before it ends inconclusive. */
  timeLimitMs?: number | undefined;
  /** Asks a harness's login whether it works; without it no login is claimed either way. */
  login?: ((harness: string) => Promise<LoginState>) | undefined;
  now?: (() => number) | undefined;
}

/** What a check's answer says about the environment, one outcome per prerequisite. `harness` is the harness whose probe gave the answer. */
export function outcomesOf(target: EnvironmentTarget, answer: PreflightAnswer, worker: Pick<ProbeWorker, "memory">, login: LoginState = "unknown", harness: string | null = target.harnesses[0] ?? null): PrerequisiteOutcome[] {
  const { environment } = target;
  const image = target.probe.spec.image.reference;
  const built = {
    image: answer.image.ok ? { ok: true as const } : { ok: false as const, reference: image, message: answer.image.message },
    sandbox: answer.sandbox,
    git: answer.git,
    ...(harness && answer.harness ? { harness: { name: harness, startable: answer.harness.startable, login } } : {}),
  };
  const all = evaluateBuiltIns(environment, built);
  // What a failed image or sandbox did not let the probe see is not reported as missing.
  if (!answer.image.ok) return all.filter((outcome) => outcome.id === `${environment}:image`);
  if (!answer.sandbox.ok) return all.filter((outcome) => outcome.id === `${environment}:image` || outcome.id === `${environment}:sandbox`);
  // A service that was not ready was left out of the start, so the ones after it were observed as well.
  const required = evaluateRequirements(target.requires, {
    commands: answer.commands,
    hosts: answer.hosts ?? {},
    services: Object.fromEntries(target.requires.services.map((name) => [name, !answer.servicesFailed.includes(name)])),
    memory: worker.memory,
  }).filter((outcome) => answer.hosts !== null || !outcome.id.startsWith("host:"));
  return [...all, ...required];
}

/** Every prerequisite the configuration declares for an environment, beyond what is built in. */
const declaredBy = (target: EnvironmentTarget, harnesses: readonly string[]): string[] => [
  ...Object.keys(target.requires.commands).map((name) => `command:${name}`),
  ...target.requires.hosts.map((host) => `host:${host}`),
  ...target.requires.services.map((name) => `service:${name}`),
  ...(target.requires.memory === undefined ? [] : ["memory"]),
  ...harnesses.flatMap((name) => [`harness:${name}`, `login:${name}`]),
];

/** Every worker that could run a job of any probe of the target, once. */
function workersOf(execution: ExecutionBackend, target: EnvironmentTarget): ProbeWorker[] {
  const found = new Map<string, ProbeWorker>();
  for (const probe of target.probes) for (const worker of execution.probeWorkers?.(probe) ?? []) if (!found.has(worker.id)) found.set(worker.id, worker);
  return [...found.values()];
}

/** The probes whose jobs the worker could run: its harness is the one each needs. */
function probesOn(execution: ExecutionBackend, target: EnvironmentTarget, worker: ProbeWorker): EnvironmentProbe[] {
  return target.probes.filter((probe) => execution.probeWorkers?.(probe).some((candidate) => candidate.id === worker.id));
}

/** The outcomes of several probes as one list: one per prerequisite, a failed one winning over a passed one. */
function merged(outcomes: readonly PrerequisiteOutcome[]): PrerequisiteOutcome[] {
  const byId = new Map<string, PrerequisiteOutcome>();
  for (const outcome of outcomes) if (!byId.has(outcome.id) || (byId.get(outcome.id)!.status === "passed" && outcome.status === "failed")) byId.set(outcome.id, outcome);
  return [...byId.values()];
}

export class EnvironmentChecker {
  readonly #options: CheckerOptions;
  readonly #running = new Map<string, Promise<CheckResult | null>>();

  constructor(options: CheckerOptions) {
    this.#options = options;
  }

  get #now(): number {
    return this.#options.now?.() ?? Date.now();
  }

  /** Checks every environment that is due on every worker that could run its jobs; resolves when those checks ended. */
  async pass(): Promise<void> {
    const { config, checks, execution } = this.#options;
    if (!execution.probeWorkers || !execution.probe) return;
    const limit = this.#options.timeLimitMs ?? CHECK_TIME_LIMIT_MS;
    const work: Promise<unknown>[] = [];
    for (const target of environmentTargets(config(), limit)) {
      for (const worker of workersOf(execution, target)) {
        const key = { repositoryId: target.repositoryId, environment: target.environment, workerId: worker.id };
        const changed = checks().setCurrent({ ...key, fingerprint: target.fingerprint, imageId: "" });
        const latest = checks().latest(key);
        const problem = checks().openProblems(target.repositoryId).some((open) => open.workerId === worker.id && (open.prerequisite.startsWith(`${target.environment}:`) || !/^(agent|script):/.test(open.prerequisite)));
        if (!changed && latest && !checkDue({ completedAt: latest.completedAt, result: latest.result, problem }, this.#now)) continue;
        work.push(this.check(target, worker));
      }
    }
    await Promise.all(work);
  }

  /**
   * Resolves once the checks under way for an environment ended: a job that is first to use an environment waits for its
   * (bounded) check, and several jobs share it. An environment never checked is checked first.
   */
  async settled(repositoryId: string, environment: EnvironmentKind): Promise<void> {
    const prefix = `${repositoryId}\0${environment}\0`;
    const running = [...this.#running].filter(([id]) => id.startsWith(prefix)).map(([, check]) => check);
    if (running.length === 0 && this.#options.checks().checkedWorkers(repositoryId, environment).length === 0) await this.pass();
    else await Promise.all(running);
    await this.#digests(repositoryId, environment);
  }

  /** A worker whose engine selects another image id for the reference than the one last checked is checked again, before work uses it. */
  async #digests(repositoryId: string, environment: EnvironmentKind): Promise<void> {
    const { config, checks, execution } = this.#options;
    if (!execution.probeWorkers || !execution.probeImage) return;
    const limit = this.#options.timeLimitMs ?? CHECK_TIME_LIMIT_MS;
    const work: Promise<unknown>[] = [];
    for (const target of environmentTargets(config(), limit)) {
      if (target.repositoryId !== repositoryId || target.environment !== environment) continue;
      for (const worker of workersOf(execution, target)) {
        const key = { repositoryId, environment, workerId: worker.id };
        const latest = checks().latest(key);
        if (!latest || latest.imageId === "") continue;
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), limit);
        const selected = await execution.probeImage(probesOn(execution, target, worker)[0] ?? target.probe, worker.id, abort.signal).catch(() => null).finally(() => clearTimeout(timer));
        if (selected === null || selected === latest.imageId) continue;
        // The replaced digest's results are stale from here on; its records stay as history.
        checks().setCurrent({ ...key, fingerprint: target.fingerprint, imageId: selected });
        work.push(this.check(target, worker));
      }
    }
    await Promise.all(work);
  }

  /** Checks one environment on one worker; a check already under way for it is the one waited for. */
  check(target: EnvironmentTarget, worker: ProbeWorker): Promise<CheckResult | null> {
    const id = `${target.repositoryId}\0${target.environment}\0${worker.id}`;
    const running = this.#running.get(id) ?? this.#run(target, worker).finally(() => this.#running.delete(id));
    this.#running.set(id, running);
    return running;
  }

  /** The login's state; no answer within the limit claims nothing. */
  async #login(harness: string, signal: AbortSignal): Promise<LoginState> {
    const probe = this.#options.login;
    if (!probe) return "unknown";
    const silent = new Promise<LoginState>((resolve) => signal.addEventListener("abort", () => resolve("unknown"), { once: true }));
    return Promise.race([probe(harness).catch((): LoginState => "unknown"), silent]);
  }

  async #run(target: EnvironmentTarget, worker: ProbeWorker): Promise<CheckResult | null> {
    const { execution, checks } = this.#options;
    const startedAt = new Date().toISOString();
    const abort = new AbortController();
    const limit = this.#options.timeLimitMs ?? CHECK_TIME_LIMIT_MS;
    const timer = setTimeout(() => abort.abort(), limit + Math.min(2_000, limit));
    let result: CheckResult;
    let prerequisites: PrerequisiteOutcome[] = [];
    const found: PrerequisiteOutcome[] = [];
    let imageId = "";
    try {
      // One probe per kind of agent job on this worker, each started like its job: what the probes share is merged, each one's harness is its own.
      const probes = probesOn(execution, target, worker);
      for (const [index, probe] of probes.entries()) {
        const answer = await execution.probe!(probe, worker.id, abort.signal);
        if (index === 0) imageId = answer.imageId ?? "";
        if (!answer.image.ok && answer.image.unbuilt) execution.markUnbuilt?.(worker.id, probe.spec.image.reference);
        const login = probe.harness && answer.harness?.startable ? await this.#login(probe.harness, abort.signal) : "unknown";
        found.push(...outcomesOf(target, answer, worker, login, probe.harness).map((outcome) => ({ ...outcome, detail: redact(outcome.detail, target.secrets), ...(outcome.engineMessage === undefined ? {} : { engineMessage: redact(outcome.engineMessage, target.secrets) }) })));
        if (!answer.image.ok || !answer.sandbox.ok) break;
      }
      prerequisites = merged(found);
      result = resultOf(prerequisites);
    } catch (error) {
      // No answer, a worker that predates the check, or the time limit: nothing is known.
      log.warn("An environment check was inconclusive", { repository: target.repositoryId, environment: target.environment, worker: worker.id }, error);
      result = "inconclusive";
    } finally {
      clearTimeout(timer);
    }
    const recorded = checks().record({ repositoryId: target.repositoryId, environment: target.environment, workerId: worker.id, fingerprint: target.fingerprint, imageId, startedAt, result, prerequisites, declared: declaredBy(target, [...new Set(probesOn(execution, target, worker).flatMap((probe) => (probe.harness ? [probe.harness] : [])))]) });
    return recorded.recorded ? result : null;
  }
}
