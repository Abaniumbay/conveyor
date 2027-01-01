// Checks the commands and network hosts a test plan records as needs, in the environment the implementation stage's agents run in.
// It records nothing in the environment checks: a need that is missing stops one item, it is not a problem of the environment.

import type { ConveyorConfig } from "../config/load";
import type { ExecutionBackend } from "../execution/types";
import { CHECK_TIME_LIMIT_MS } from "./schedule";
import { needsProbes } from "./targets";

export interface NeedsToCheck {
  commands: readonly string[];
  hosts: readonly string[];
}

/** `available`: every need was found; `missing`: the needs no answering worker has; `inconclusive`: nothing can be said, with why. */
export type NeedsOutcome =
  | { status: "available" }
  | { status: "missing"; commands: string[]; hosts: string[] }
  | { status: "inconclusive"; reason: string };

export interface NeedsCheckOptions {
  timeLimitMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

const inconclusive = (reason: string): NeedsOutcome => ({ status: "inconclusive", reason });

/**
 * Probes every kind of implementation agent job on every worker that could run it. A need is available when some worker has it under
 * every kind; missing when every worker lacks it; a worker that did not answer, a container that did not start or a host that could
 * not be tried leaves the whole check inconclusive.
 */
export async function checkNeeds(config: ConveyorConfig, repositoryId: string, execution: ExecutionBackend | undefined, needs: NeedsToCheck, options: NeedsCheckOptions = {}): Promise<NeedsOutcome> {
  if (needs.commands.length === 0 && needs.hosts.length === 0) return { status: "available" };
  const limit = options.timeLimitMs ?? CHECK_TIME_LIMIT_MS;
  const probes = needsProbes(config, repositoryId, needs, limit);
  if (probes.length === 0) return { status: "available" };
  if (!execution?.probeWorkers || !execution.probe) return inconclusive("no worker can run the check");
  // Workers per probe: a job of that kind is placed on one of them.
  const workersOf = probes.map((probe) => execution.probeWorkers!(probe));
  if (workersOf.some((workers) => workers.length === 0)) return inconclusive("no worker can run the check");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), limit + Math.min(2_000, limit));
  const forward = () => abort.abort();
  options.signal?.addEventListener("abort", forward, { once: true });
  if (options.signal?.aborted) abort.abort();
  try {
    // Per probe, per need: whether each answering worker has it.
    const haves: Array<Map<string, boolean[]>> = probes.map(() => new Map());
    for (const [index, probe] of probes.entries()) {
      for (const worker of workersOf[index]!) {
        const silent = new Promise<never>((_, reject) => abort.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
        const answer = await Promise.race([execution.probe(probe, worker.id, abort.signal), silent]).catch((error: unknown) => {
          if (abort.signal.aborted) return "time limit" as const;
          return `${worker.name} did not answer: ${error instanceof Error ? error.message : String(error)}`;
        });
        if (typeof answer === "string") return inconclusive(answer === "time limit" ? "the check ran out of time" : answer);
        if (!answer.image.ok) return inconclusive(`the agent image cannot be started on ${worker.name}: ${answer.image.message}`);
        if (!answer.sandbox.ok) return inconclusive(`the sandbox cannot be started on ${worker.name}: ${answer.sandbox.message}`);
        if (needs.hosts.length > 0 && answer.hosts === null) return inconclusive(`the image has no program to try a connection, so ${needs.hosts.join(", ")} could not be observed`);
        for (const command of needs.commands) {
          const seen = answer.commands[command];
          if (seen === undefined) return inconclusive(`${command} was not observed on ${worker.name}`);
          haves[index]!.set(`command:${command}`, [...(haves[index]!.get(`command:${command}`) ?? []), seen.found]);
        }
        for (const host of needs.hosts) {
          const seen = answer.hosts?.[host];
          if (seen === undefined) return inconclusive(`${host} was not observed on ${worker.name}`);
          haves[index]!.set(`host:${host}`, [...(haves[index]!.get(`host:${host}`) ?? []), seen]);
        }
      }
    }
    const lacking = (key: string) => haves.some((byNeed) => !(byNeed.get(key) ?? []).some(Boolean));
    const commands = needs.commands.filter((command) => lacking(`command:${command}`));
    const hosts = needs.hosts.filter((host) => lacking(`host:${host}`));
    return commands.length + hosts.length === 0 ? { status: "available" } : { status: "missing", commands, hosts };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", forward);
  }
}
