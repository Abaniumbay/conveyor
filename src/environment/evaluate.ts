// What a check's observations say about a repository's requirements. Pure: the probes in the container, on the
// worker and on the network only observe; every verdict and every sentence a person reads is made here.

import { parseRange, parseVersion, type Requirements } from "../config/requirements";
import type { PrerequisiteOutcome } from "../db/environment-checks";

/** What one probe saw for a command: absent, or present with the first line of its version output. */
export type CommandObservation = { found: false } | { found: true; version: string };

export interface Observations {
  commands: Readonly<Record<string, CommandObservation>>;
  /** Whether each required host accepted a connection under the run's own network policy. */
  hosts: Readonly<Record<string, boolean>>;
  /** Whether each required service became ready in the job's pod within its timeout. */
  services: Readonly<Record<string, boolean>>;
  /** The worker's total memory in bytes, and what the operator's machine limit leaves of it. */
  memory?: { total: number; limit?: number | undefined } | undefined;
}

const pass = (id: string, detail: string): PrerequisiteOutcome => ({ id, status: "passed", detail });
const fail = (id: string, detail: string, engineMessage?: string): PrerequisiteOutcome => ({ id, status: "failed", detail, ...(engineMessage === undefined ? {} : { engineMessage }) });

const gib = (bytes: number) => `${Math.round((bytes / 1024 ** 3) * 100) / 100} GiB`;

/** One outcome per declared requirement, in the order commands, hosts, services, memory. */
export function evaluateRequirements(requires: Requirements, seen: Observations): PrerequisiteOutcome[] {
  const outcomes: PrerequisiteOutcome[] = [];
  for (const [name, range] of Object.entries(requires.commands)) {
    const id = `command:${name}`;
    const observation = seen.commands[name];
    if (!observation?.found) {
      outcomes.push(fail(id, `the command ${name} is missing`));
      continue;
    }
    if (range === "any") {
      outcomes.push(pass(id, `${name} is present`));
      continue;
    }
    const version = parseVersion(observation.version);
    if (!version) {
      outcomes.push(fail(id, `the version of ${name} could not be read (required ${range})`));
      continue;
    }
    const text = `${version.major}.${version.minor}.${version.patch}`;
    outcomes.push(parseRange(range)!(version) ? pass(id, `${name} ${text} satisfies ${range}`) : fail(id, `${name} is ${text}, required ${range}`));
  }
  for (const host of requires.hosts) {
    outcomes.push(seen.hosts[host] === true ? pass(`host:${host}`, `${host} is reachable`) : fail(`host:${host}`, `the host ${host} is unreachable under this run's network policy`));
  }
  for (const name of requires.services) {
    outcomes.push(seen.services[name] === true ? pass(`service:${name}`, `${name} became ready`) : fail(`service:${name}`, `the service ${name} did not become ready in the job's pod`));
  }
  if (requires.memory !== undefined && seen.memory) {
    const available = Math.min(seen.memory.total, seen.memory.limit ?? seen.memory.total);
    outcomes.push(available >= requires.memory
      ? pass("memory", `the worker offers ${gib(available)}, at least ${gib(requires.memory)}`)
      : fail("memory", `the worker offers ${gib(available)}, below the required minimum of ${gib(requires.memory)}`));
  }
  return outcomes;
}

export interface BuiltIns {
  /** Whether the engine prepared the job's image; the engine's message when it did not. */
  image: { ok: true } | { ok: false; reference: string; message: string };
  /** Whether a container with the environment's sandbox started; the failure when it did not. */
  sandbox: { ok: true } | { ok: false; message: string };
  git: boolean;
  /** An agent environment only. */
  harness?: { name: string; startable: boolean; login: "valid" | "expired" | "unknown" } | undefined;
}

/** What an engine's message may contribute to a result: only these phrases, never the message itself, which can carry a credential (a registry URL with a login, a token in an error). */
const SAFE_DIAGNOSTICS: readonly RegExp[] = [
  /no image found in (?:image index|manifest list) for architecture/i,
  /cannot create user namespace/i,
  /manifest unknown/i,
  /name unknown/i,
  /requested access to the resource is denied/i,
  /unauthorized/i,
  /permission denied/i,
  /operation not permitted/i,
  /no space left on device/i,
  /read-only file system/i,
  /(?:cannot|can't) allocate memory|out of memory/i,
  /executable file not found/i,
  /exec format error/i,
  /(?:i\/o|tls handshake|connection) time(?:d)? ?out|timed out|deadline exceeded/i,
  /connection refused/i,
  /network is unreachable/i,
  /no such host/i,
  /no such file or directory/i,
  /not found/i,
];

/** The safe reason an engine's diagnostic stands for: a known phrase of it, or a plain sentence that it was not recognised. */
export function safeDiagnostic(message: string): string {
  for (const phrase of SAFE_DIAGNOSTICS) {
    const found = phrase.exec(message);
    if (found) return found[0];
  }
  return "the engine reported an error that is not listed here; see the worker's log";
}

/** What every environment needs whatever the repository says: the image, the sandbox, Git and, for an agent, its harness and login. */
export function evaluateBuiltIns(environment: "agent" | "script", built: BuiltIns): PrerequisiteOutcome[] {
  const outcomes: PrerequisiteOutcome[] = [];
  // The image and the sandbox belong to one environment: another one may use another image.
  outcomes.push(built.image.ok ? pass(`${environment}:image`, "the image is prepared") : fail(`${environment}:image`, `the image ${built.image.reference} is unavailable: ${safeDiagnostic(built.image.message)}`, built.image.message));
  outcomes.push(built.sandbox.ok ? pass(`${environment}:sandbox`, "the sandbox started") : fail(`${environment}:sandbox`, `the sandbox cannot start: ${safeDiagnostic(built.sandbox.message)}`, built.sandbox.message));
  outcomes.push(built.git ? pass(`${environment}:git`, "git is available") : fail(`${environment}:git`, "git is unavailable"));
  if (built.harness) {
    const { name, startable, login } = built.harness;
    outcomes.push(startable ? pass(`harness:${name}`, `${name} starts`) : fail(`harness:${name}`, `the harness ${name} is unavailable: it cannot start in this environment`));
    // An unanswered probe claims nothing: the login is neither passed nor failed then.
    if (startable && login !== "unknown") outcomes.push(login === "valid" ? pass(`login:${name}`, `the ${name} login is valid`) : fail(`login:${name}`, `the ${name} login has expired`));
  }
  return outcomes;
}

/** A check's overall result: failed when any prerequisite failed, otherwise healthy. */
export const resultOf = (outcomes: readonly PrerequisiteOutcome[]): "healthy" | "failed" => (outcomes.some((outcome) => outcome.status === "failed") ? "failed" : "healthy");

/** Replaces every secret value in a text, so that no result, event or report carries one. */
export function redact(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) if (secret.length > 0) result = result.split(secret).join("[redacted]");
  // A credential the configuration does not list, met in an engine's message: a named assignment or a bearer token.
  return result
    .replace(/\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|authorization|credentials?)\s*[=:]\s*)(?:bearer\s+)?\S+/gi, "$1[redacted]")
    .replace(/\bbearer\s+[\w.~+/-]{8,}=*/gi, "bearer [redacted]");
}
