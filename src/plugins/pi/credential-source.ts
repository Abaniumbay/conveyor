// The host side of a routed pi subscription run: the real `openai-codex` login stays in the service's
// pi `auth.json` and is read here for every relayed request. An expired access token is refreshed on
// the host, one refresh at a time per file, and only that provider's record is replaced (atomically,
// every other entry kept); the run never sees any of it.

import path from "node:path";

import { postToken, replaceRecord, serialized } from "../../core/credential-refresh";
import { readRegularFile } from "../../core/paths";

/** pi's public OAuth client for the ChatGPT subscription and the endpoint it refreshes against. */
export const PI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const PI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";

/** A token expiring within this slack is refreshed before the request in flight uses it. */
const EXPIRY_SLACK_MS = 60_000;

type Json = Record<string, unknown>;

export interface PiLoginSourceOptions {
  /** The service's pi agent directory, holding the real `auth.json`. */
  serviceDirectory: string;
  provider: string;
  /** Test seams: the token endpoint, its trust anchor and the clock. */
  tokenUrl?: string | undefined;
  ca?: string | Buffer | undefined;
  now?: () => number;
}

function parseObject(content: Buffer | undefined): Json | undefined {
  if (!content) return undefined;
  try {
    const value = JSON.parse(content.toString("utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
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

/** Whether the service's `auth.json` holds a well-formed OAuth login for `provider`; its non-secret account id when it has one. */
export async function readOauthLogin(serviceDirectory: string, provider: string): Promise<{ accountId?: string } | undefined> {
  const record = oauthLogin(parseObject(await readRegularFile(path.join(serviceDirectory, "auth.json"))), provider);
  if (!record) return undefined;
  const accountId = text(record.accountId);
  return accountId ? { accountId } : {};
}

/**
 * Returns the function the credential relay calls for every request. It re-reads the record each
 * time (a login rotated on the host applies at once) and throws (so the relay fails closed) when
 * there is no usable login or the refresh fails. Errors never carry token values or the answer.
 */
export function piCredentialSource(options: PiLoginSourceOptions): () => Promise<string> {
  const file = path.join(options.serviceDirectory, "auth.json");
  const now = options.now ?? Date.now;

  async function refresh(): Promise<string> {
    // Re-read inside the queue: an earlier refresh may have finished, and a host edit made meanwhile is kept.
    const auth = parseObject(await readRegularFile(file));
    const record = oauthLogin(auth, options.provider);
    if (!auth || !record) throw new Error("the pi subscription login is missing or unreadable");
    if ((record.expires as number) > now() + EXPIRY_SLACK_MS) return record.access as string;
    const answer = await postToken(
      options.tokenUrl ?? PI_CODEX_TOKEN_URL,
      new URLSearchParams({ grant_type: "refresh_token", refresh_token: record.refresh as string, client_id: PI_CODEX_CLIENT_ID }).toString(),
      "application/x-www-form-urlencoded",
      options.ca,
    );
    if (answer.status !== 200) throw new Error(`the pi subscription token refresh was refused (HTTP ${answer.status})`);
    const issued = parseObject(Buffer.from(answer.body));
    const access = text(issued?.access_token);
    if (!issued || !access) throw new Error("the pi subscription token refresh returned no access token");
    const lifetime = typeof issued.expires_in === "number" && Number.isFinite(issued.expires_in) ? issued.expires_in : undefined;
    if (lifetime === undefined || lifetime <= 0) throw new Error("the pi subscription token refresh returned no lifetime");
    // The host may have edited the file during the call: merge into what is there now, unless the login itself was replaced.
    const latest = parseObject(await readRegularFile(file));
    const latestRecord = oauthLogin(latest, options.provider);
    if (!latest || !latestRecord || latestRecord.refresh !== record.refresh) throw new Error("the pi subscription login changed during its refresh");
    const updated: Json = {
      ...latest,
      [options.provider]: { ...latestRecord, access, refresh: text(issued.refresh_token) ?? record.refresh, expires: now() + lifetime * 1000 },
    };
    await replaceRecord(file, updated);
    return access;
  }

  return async () => {
    const record = oauthLogin(parseObject(await readRegularFile(file)), options.provider);
    if (!record) throw new Error("the pi subscription login is missing or unreadable");
    if ((record.expires as number) > now() + EXPIRY_SLACK_MS) return record.access as string;
    return serialized(file, refresh);
  };
}
