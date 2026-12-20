// The host side of a routed pi subscription run: the real `openai-codex` login stays in the service's
// pi `auth.json` and is read here for every relayed request. An expired access token is refreshed on
// the host, one refresh at a time per file, and only that provider's record is replaced (atomically,
// every other entry kept); the run never sees any of it.

import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

import { postToken, replaceRecord, serialized, withFileLock } from "../../core/credential-refresh";

/** pi's public OAuth client for the ChatGPT subscription and the endpoint it refreshes against. */
export const PI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
/** The provider whose subscription (OAuth) login the coordinator holds and refreshes. */
export const SUBSCRIPTION_PROVIDER = "openai-codex";
export const PI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

type Json = Record<string, unknown>;

export interface PiLoginSourceOptions {
  /** The service's pi agent directory, holding the real `auth.json`. */
  serviceDirectory: string;
  provider: string;
  /** The account the run was launched for: a login of another account (the operator switched) fails the request. */
  accountId?: string | undefined;
  /** Test seams: the token endpoint, its trust anchor and the clock. */
  tokenUrl?: string | undefined;
  ca?: string | Buffer | undefined;
  now?: () => number;
}

function parseObject(content: Buffer | string | undefined): Json | undefined {
  if (content === undefined) return undefined;
  try {
    const value = JSON.parse(content.toString()) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

/** The service's `auth.json` (an alias such as a symlink is followed: the service's directory is trusted) and where it really is. */
async function readAuth(serviceDirectory: string): Promise<{ file: string; auth: Json | undefined }> {
  const alias = path.join(serviceDirectory, "auth.json");
  const file = await realpath(alias).catch(() => alias);
  const content = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "EISDIR") return undefined;
    throw error;
  });
  return { file, auth: parseObject(content) };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The subscription record of `provider` in a parsed `auth.json`, when it is a well-formed pi OAuth login. */
export function oauthLogin(auth: Json | undefined, provider: string): Json | undefined {
  const entry = auth?.[provider];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
  const record = entry as Json;
  if (record.type !== "oauth" || !text(record.access) || !text(record.refresh) || typeof record.expires !== "number") return undefined;
  return record;
}

/** The account id of a login: its stored one, else the claim pi itself reads from the access token. */
function accountOf(record: Json): string | undefined {
  const stored = text(record.accountId);
  if (stored) return stored;
  try {
    const payload = JSON.parse(Buffer.from(String(record.access).split(".")[1] ?? "", "base64url").toString("utf8")) as Json;
    return text((payload["https://api.openai.com/auth"] as Json | undefined)?.chatgpt_account_id);
  } catch {
    return undefined;
  }
}

/** Whether the service's `auth.json` holds a well-formed OAuth login for `provider`; its non-secret account id when it has one. */
export async function readOauthLogin(serviceDirectory: string, provider: string): Promise<{ accountId?: string } | undefined> {
  const record = oauthLogin((await readAuth(serviceDirectory)).auth, provider);
  if (!record) return undefined;
  const accountId = accountOf(record);
  return accountId ? { accountId } : {};
}

/** Whether `auth` (an `auth.json` content) holds an OAuth login for `provider`, however malformed. */
export function holdsOauthLogin(auth: Buffer | string, provider: string): boolean {
  const entry = parseObject(auth)?.[provider];
  return typeof entry === "object" && entry !== null && (entry as Json).type === "oauth";
}

/** A token the relay can send as a header value. */
const HEADER_TOKEN = /^[\x21-\x7e]+$/;

/**
 * Returns the function the credential relay calls for every request. It re-reads the record each
 * time (a login rotated on the host applies at once) and throws (so the relay fails closed) when
 * there is no usable login, it is another account's, or the refresh fails. The stored expiry alone
 * decides a refresh. Errors never carry token values or the answer.
 */
export function piCredentialSource(options: PiLoginSourceOptions): () => Promise<string> {
  const now = options.now ?? Date.now;
  const current = async (): Promise<{ file: string; auth: Json; record: Json }> => {
    const { file, auth } = await readAuth(options.serviceDirectory);
    const record = oauthLogin(auth, options.provider);
    if (!auth || !record) throw new Error("the pi subscription login is missing or unreadable");
    if (accountOf(record) !== options.accountId) throw new Error("the pi subscription login is another account's than the run was started with");
    return { file, auth, record };
  };
  const fresh = (record: Json): boolean => (record.expires as number) > now();

  async function refresh(): Promise<string> {
    // Re-read inside the queue: an earlier refresh may have finished, and a host edit made meanwhile is kept.
    const { file, record } = await current();
    if (fresh(record)) return record.access as string;
    const answer = await postToken(
      options.tokenUrl ?? PI_CODEX_TOKEN_URL,
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: record.refresh as string, client_id: PI_CODEX_CLIENT_ID }).toString(),
      "application/x-www-form-urlencoded",
      options.ca,
    );
    if (answer.status !== 200) throw new Error(`the pi subscription token refresh was refused (HTTP ${answer.status})`);
    const issued = parseObject(answer.body);
    const access = text(issued?.access_token);
    const refreshToken = issued?.refresh_token === undefined ? record.refresh as string : text(issued.refresh_token);
    const lifetime = issued?.expires_in;
    if (!issued || !access || !HEADER_TOKEN.test(access) || !refreshToken) throw new Error("the pi subscription token refresh returned no usable token");
    if (typeof lifetime !== "number" || !Number.isFinite(lifetime) || lifetime <= 0) throw new Error("the pi subscription token refresh returned no lifetime");
    const expires = Math.floor(now() + lifetime * 1000);
    if (!Number.isSafeInteger(expires)) throw new Error("the pi subscription token refresh returned an unusable lifetime");
    // Under pi's own file lock, so an operator's pi cannot interleave: merge into what is there now, unless the login itself changed.
    return withFileLock(path.join(options.serviceDirectory, "auth.json"), async () => {
      const latest = await current();
      const unchanged = (["access", "refresh", "expires"] as const).every((field) => latest.record[field] === record[field]);
      if (!unchanged) {
        // The host replaced the login meanwhile: a newer current one wins, anything else fails the request.
        if (fresh(latest.record)) return latest.record.access as string;
        throw new Error("the pi subscription login changed during its refresh");
      }
      await replaceRecord(latest.file, { ...latest.auth, [options.provider]: { ...latest.record, access, refresh: refreshToken, expires } });
      return access;
    });
  }

  return async () => {
    const { record } = await current();
    if (fresh(record)) return record.access as string;
    return serialized(path.join(options.serviceDirectory, "auth.json"), refresh);
  };
}
