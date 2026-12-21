// pi keeps its login, settings and MCP servers in its agent directory (`PI_CODING_AGENT_DIR`). Each
// run gets a private one inside its own home, holding a copy of the service's login and the
// settings and servers Conveyor chooses; what the run produced is synchronised back when it ends.

import { constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { lstat, mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { ContainerSetupError } from "../../isolation/agent-container";
import { withFileLock } from "../../core/credential-refresh";
import { sessionProblem } from "../../harness/sessions";
import { holdsOauthLogin, piAuthFile, SUBSCRIPTION_PROVIDER } from "./credential-source";
import type { Environment } from "../../isolation/environment";

/** The variable that points pi at its agent directory. */
export const PI_AGENT_DIRECTORY = "PI_CODING_AGENT_DIR";
/** The login files a run starts from: credentials, and custom providers and models. */
const LOGIN_FILES = ["auth.json", "models.json"] as const;
/** Where a run's private agent directory keeps its sessions (`--session-dir`). */
const PRIVATE_SESSIONS = "sessions";
/** The private sessions folder of a run whose sanitized home is `home`: pi's `--session-dir`, and what a worker returns. */
export function privatePiSessions(home: string): string {
  return path.join(privatePiAgentDirectory(home), PRIVATE_SESSIONS);
}
/** Whether a session file (`<timestamp>_<session id>.jsonl`) is the one of exactly this session; a timestamp holds no `_`. */
function isSessionFile(file: string, sessionId: string): boolean {
  const name = path.basename(file);
  const underscore = name.indexOf("_");
  return underscore > 0 && name.endsWith(".jsonl") && name.slice(underscore + 1, -".jsonl".length) === sessionId;
}
/** Where the service's agent directory keeps Conveyor's run sessions, apart from the operator's own. */
const SERVICE_SESSIONS = "conveyor-sessions";
/** A session id pi accepts: letters, digits, `.`, `_` and `-`, starting and ending with a letter or digit. */
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
/** A session file pi writes: `<timestamp>_<session id>.jsonl`. */
const SESSION_FILE = /^[A-Za-z0-9._-]+_[A-Za-z0-9._-]+\.jsonl$/;

/** The service's own pi agent directory: the configured one, the inherited variable, or `~/.pi/agent`. */
export function servicePiAgentDirectory(overrides?: Record<string, string>, parent: Environment = process.env): string {
  const configured = overrides?.[PI_AGENT_DIRECTORY] ?? parent[PI_AGENT_DIRECTORY];
  if (configured) return configured;
  if (!parent.HOME) throw new Error(`cannot locate ~/.pi/agent: neither ${PI_AGENT_DIRECTORY} nor HOME is set`);
  return path.join(parent.HOME, ".pi", "agent");
}

/** The private agent directory of a run whose sanitized home is `home`. */
export function privatePiAgentDirectory(home: string): string {
  return path.join(home, ".pi", "agent");
}

export interface PiAgentDirectory {
  /** The private agent directory, for `PI_CODING_AGENT_DIR`. */
  directory: string;
  /** Its session directory, for `--session-dir`. */
  sessions: string;
  /** The resumed session's file inside it, for `--session`. */
  resumeFile?: string;
  /** The `auth.json` the run started with (undefined when it had none): what its end is compared with. */
  initialAuth?: Buffer | undefined;
}

/**
 * Creates a run's private agent directory inside its home: the service's login copied in, Conveyor's
 * own `settings.json` and `mcp.json` (never the operator's), and the resumed session's record.
 */
export async function preparePiAgentDirectory(options: {
  home: string;
  serviceDirectory: string;
  settings: Record<string, unknown>;
  mcp: Record<string, unknown>;
  resumeSessionId?: string | undefined;
  /** A containerized run: a login the relay does not route fails the setup, naming its provider, instead of being copied into the run's home. */
  withoutCredentials?: boolean | undefined;
  /** The provider the run uses, named in that failure. */
  provider?: string | undefined;
  /** A routed run: the service's login is not copied; `writeRoutedPiLogin` gives the run its placeholder login when the relay is up. */
  routed?: boolean | undefined;
}): Promise<PiAgentDirectory> {
  const directory = privatePiAgentDirectory(options.home);
  const sessions = path.join(directory, PRIVATE_SESSIONS);
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  let initialAuth: Buffer | undefined;
  for (const name of options.routed ? [] : LOGIN_FILES) {
    const content = await readServiceFile(path.join(options.serviceDirectory, name));
    // The coordinator's subscription login never goes into a private copy: a run that does not use it has no need of it, and a run that does is routed.
    const written = content && name === "auth.json" ? withoutSubscription(content) : content;
    // A subscription login that was not routed (malformed) is dropped above, but a run that needs it has no login at all.
    if (content && name === "auth.json" && options.withoutCredentials && options.provider === SUBSCRIPTION_PROVIDER && holdsOauthLogin(content, SUBSCRIPTION_PROVIDER)) {
      throw new ContainerSetupError(`pi's ${SUBSCRIPTION_PROVIDER} login is not a well-formed subscription login, so it cannot be routed through the credential relay, and a container never holds a real credential: run pi without an image`);
    }
    if (written && options.withoutCredentials && holdsCredential(name, written)) {
      const providers = [...new Set([options.provider, ...storedProviders(name, written)].filter((provider): provider is string => Boolean(provider)))];
      throw new ContainerSetupError(`pi's ${name} holds a login for ${providers.join(", ") || "a provider"} that cannot be routed through the credential relay, and a container never holds a real credential: run pi without an image`);
    }
    if (name === "auth.json") initialAuth = written;
    if (written) await writeFile(path.join(directory, name), written, { mode: 0o600 });
  }
  await writeFile(path.join(directory, "settings.json"), `${JSON.stringify(options.settings, null, 2)}\n`, { mode: 0o600 });
  await writeFile(path.join(directory, "mcp.json"), `${JSON.stringify(options.mcp, null, 2)}\n`, { mode: 0o600 });
  if (!options.resumeSessionId) return { directory, sessions, initialAuth };
  if (!SESSION_ID.test(options.resumeSessionId)) throw new Error(`cannot resume pi session ${JSON.stringify(options.resumeSessionId)}: it is not a pi session id`);
  const stored = path.join(options.serviceDirectory, SERVICE_SESSIONS);
  const name = (await readdir(stored).catch(() => [] as string[])).filter((file) => isSessionFile(file, options.resumeSessionId!)).sort().at(-1);
  const content = name ? await readServiceFile(path.join(stored, name)) : undefined;
  if (!name || !content) throw new Error(`cannot resume pi session ${options.resumeSessionId}: its record is not in ${stored}`);
  const resumeFile = path.join(sessions, name);
  await writeFile(resumeFile, content, { mode: 0o600 });
  return { directory, sessions, resumeFile, initialAuth };
}

/** An `auth.json` content without the subscription login; anything else is returned as it is. */
function withoutSubscription(content: Buffer): Buffer {
  if (!holdsOauthLogin(content, SUBSCRIPTION_PROVIDER)) return content;
  const { [SUBSCRIPTION_PROVIDER]: _subscription, ...rest } = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
  return Buffer.from(`${JSON.stringify(rest, null, 2)}\n`);
}

/** Keys whose values are credentials in a provider's model configuration; a routed run never carries them. */
const SECRET_KEYS = new Set(["apiKey", "headers", "authHeader"]);

function withoutKeys(value: unknown, dropped: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutKeys(entry, dropped));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => !dropped.has(name)).map(([name, entry]) => [name, withoutKeys(entry, dropped)]));
}

/** A subscription's model definitions also lose their own endpoint: a model's `baseUrl` would override the provider's relay. */
const SECRET_AND_ENDPOINT_KEYS = new Set([...SECRET_KEYS, "baseUrl"]);

/** The provider keys of `models.json` a routed run keeps: its model definitions, never its endpoint or credentials. */
const KEPT_PROVIDER_KEYS = ["name", "api", "compat", "models", "modelOverrides"] as const;

/** A subscription placeholder login's refresh token (never a working one) and expiry (far enough that pi never refreshes). */
const PLACEHOLDER_REFRESH = "conveyor-relay-no-refresh";
const PLACEHOLDER_EXPIRES = 4102444800000;

/**
 * Gives a routed run its login: `auth.json` holds only the run's placeholder for `provider` (none of the
 * service's other logins), and `models.json` points that provider at the relay at `url` without
 * replacing its built-in models. Model definitions the service configured for the provider are kept;
 * every other provider and every credential in the service's `models.json` is left out.
 */
export async function writeRoutedPiLogin(options: {
  directory: string;
  serviceDirectory: string;
  provider: string;
  url: string;
  placeholder: string;
  /**
   * The kind of login: an API key (`authHeader`: also send the placeholder as a Bearer token, for a
   * provider whose pi client uses another header) or a subscription, whose `auth.json` holds an OAuth
   * record pi accepts without refreshing, never the real one.
   */
  login: { type: "api_key"; authHeader: boolean } | { type: "oauth"; accountId?: string | undefined };
}): Promise<void> {
  const service = await readServiceFile(path.join(options.serviceDirectory, "models.json"));
  let providers: unknown;
  try {
    providers = (JSON.parse(service?.toString("utf8") ?? "{}") as { providers?: unknown } | null)?.providers;
  } catch {
    providers = undefined;
  }
  const configured = typeof providers === "object" && providers !== null ? (providers as Record<string, unknown>)[options.provider] : undefined;
  const entry = typeof configured === "object" && configured !== null && !Array.isArray(configured) ? (configured as Record<string, unknown>) : {};
  const { login } = options;
  const dropped = login.type === "oauth" ? SECRET_AND_ENDPOINT_KEYS : SECRET_KEYS;
  const kept = Object.fromEntries(KEPT_PROVIDER_KEYS.filter((name) => entry[name] !== undefined).map((name) => [name, withoutKeys(entry[name], dropped)]));
  const models = { providers: { [options.provider]: { ...kept, baseUrl: options.url, ...(login.type === "api_key" && login.authHeader ? { authHeader: true } : {}) } } };
  const record = login.type === "oauth"
    ? { type: "oauth", access: options.placeholder, refresh: PLACEHOLDER_REFRESH, expires: PLACEHOLDER_EXPIRES, ...(login.accountId ? { accountId: login.accountId } : {}) }
    : { type: "api_key", key: options.placeholder };
  await writeFile(path.join(options.directory, "auth.json"), `${JSON.stringify({ [options.provider]: record }, null, 2)}\n`, { mode: 0o600 });
  await writeFile(path.join(options.directory, "models.json"), `${JSON.stringify(models, null, 2)}\n`, { mode: 0o600 });
}

export async function piSessionProblem({ sessionId, env }: { sessionId: string; env?: Record<string, string> | undefined }): Promise<string | null> {
  return sessionProblem(path.join(servicePiAgentDirectory(env), SERVICE_SESSIONS), (relative) => isSessionFile(relative, sessionId));
}

/** Whether a login file carries a credential: any `auth.json` content, or a custom provider's key in `models.json`. */
function holdsCredential(name: string, content: Buffer): boolean {
  return name === "auth.json" ? content.toString("utf8").trim() !== "" && content.toString("utf8").trim() !== "{}" : /"(apiKey|api_key|token|secret)"/i.test(content.toString("utf8"));
}

/** The providers a login file names: the keys of `auth.json`, the providers of `models.json`. */
function storedProviders(name: string, content: Buffer): string[] {
  const value = loginRecords(content);
  const providers = name === "auth.json" ? value : value.providers;
  return typeof providers === "object" && providers !== null && !Array.isArray(providers) ? Object.keys(providers) : [];
}

/** Returns the run's session records to the service's; an existing record is replaced only for the session the run resumed. */
async function syncSessions(directory: string, serviceDirectory: string, resumeSessionId: string | undefined): Promise<void> {
  const sessions = path.join(directory, PRIVATE_SESSIONS);
  if (!(await isRealDirectory(sessions))) return;
  for (const entry of await readdir(sessions, { withFileTypes: true })) {
    if (!entry.isFile() || !SESSION_FILE.test(entry.name)) continue;
    const content = await readRegularFile(path.join(sessions, entry.name));
    if (!content) continue;
    const target = path.join(serviceDirectory, SERVICE_SESSIONS, entry.name);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    // The agent could write there: only the record of the session it resumed is replaced, never another one.
    const own = resumeSessionId !== undefined && isSessionFile(entry.name, resumeSessionId);
    await writeFile(target, content, { mode: 0o600, flag: own ? "w" : "wx" }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }
}

/**
 * Returns what a run produced in its private agent directory to the service's: its session records
 * (so a later run can resume them) and a refreshed login. Nothing else comes back.
 */
export async function syncPiAgentDirectory(options: { home: string; serviceDirectory: string; resumeSessionId?: string | undefined; /** A routed run's login is a placeholder: it never replaces the service's. */ routed?: boolean | undefined; /** What the run's `auth.json` started as: only what the run changed is returned. */ initialAuth?: Buffer | undefined }): Promise<void> {
  // The private directory is writable by the agent, so nothing in it is trusted: each directory on
  // the way must be a real directory (never a symlink to elsewhere), only regular files are read
  // (never through a final symlink), and only a well-formed login is promoted.
  const directory = privatePiAgentDirectory(options.home);
  for (const step of [options.home, path.join(options.home, ".pi"), directory]) if (!(await isRealDirectory(step))) return;
  await syncSessions(directory, options.serviceDirectory, options.resumeSessionId);
  if (options.routed) return;
  const updated = await readRegularFile(path.join(directory, "auth.json"));
  if (!updated || !isJsonObject(updated)) return;
  await mkdir(options.serviceDirectory, { recursive: true, mode: 0o700 });
  // Under pi's own file lock, on the file where it really is: only what the run changed is merged into
  // what the service has now (a host edit made meanwhile survives), and the subscription login is never the run's to return.
  const file = await piAuthFile(options.serviceDirectory);
  await withFileLock(file, async () => {
    const current = await readServiceFile(file);
    const merged = mergedLogin(updated, options.initialAuth, current);
    if (merged && (!current || !merged.equals(current))) await writeFile(file, merged, { mode: 0o600 });
  });
}

function loginRecords(content: Buffer | undefined): Record<string, unknown> {
  try {
    const value = content ? (JSON.parse(content.toString("utf8")) as unknown) : undefined;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The service's `auth.json` with the run's own changes (records it added, changed or removed) applied; undefined when it changed nothing. */
function mergedLogin(updated: Buffer, initial: Buffer | undefined, current: Buffer | undefined): Buffer | undefined {
  const returned = loginRecords(updated);
  const started = loginRecords(initial);
  const latest = loginRecords(current);
  const next = { ...latest };
  let changed = false;
  for (const [name, record] of Object.entries(returned)) {
    // A private subscription login is never promoted; the service's own stays as it is.
    if (name === SUBSCRIPTION_PROVIDER && holdsOauthLogin(Buffer.from(JSON.stringify({ [name]: record })), name)) continue;
    if (isDeepStrictEqual(record, started[name])) continue;
    next[name] = record;
    changed = true;
  }
  for (const name of Object.keys(started)) {
    if (name in returned || name === SUBSCRIPTION_PROVIDER) continue;
    delete next[name];
    changed = true;
  }
  if (changed && isDeepStrictEqual(next, returned)) return updated;
  return changed ? Buffer.from(`${JSON.stringify(next, null, 2)}\n`) : undefined;
}

async function isRealDirectory(directory: string): Promise<boolean> {
  try {
    return (await lstat(directory)).isDirectory();
  } catch {
    return false;
  }
}

/** Reads a file of the service's own agent directory, which is trusted; a missing one yields undefined. */
async function readServiceFile(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Reads a regular file without following a final symlink; anything else yields undefined. */
async function readRegularFile(file: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await handle.stat()).isFile()) return undefined;
    return await handle.readFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

function isJsonObject(content: Buffer): boolean {
  try {
    const value = JSON.parse(content.toString("utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}
