// Asks a harness's login whether it still works, on the coordinator: the real login stays in the service's home and never goes to
// a worker. Only an answer of the harness's own endpoint that refuses the login says it expired; anything else (no answer, an
// unreadable record, a harness with no probe) claims nothing. No answer carries a token.

import { codexCredentialSource } from "../plugins/codex/credential-source";
import { serviceCodexHome } from "../plugins/codex/home";

export type LoginState = "valid" | "expired" | "unknown";
export type LoginProbe = (harness: string) => Promise<LoginState>;

export interface CodexLoginSeams {
  env?: Record<string, string | undefined>;
  tokenUrl?: string | undefined;
  ca?: string | Buffer | undefined;
}

/** What the Codex login says: it is used (and refreshed, as a run would) and the refresh refused means it expired. */
export async function codexLogin(seams: CodexLoginSeams = {}): Promise<LoginState> {
  let home: string;
  try {
    home = serviceCodexHome(undefined, (seams.env ?? process.env) as NodeJS.ProcessEnv);
  } catch {
    return "unknown";
  }
  try {
    await codexCredentialSource({ serviceHome: home, mode: "chatgpt", tokenUrl: seams.tokenUrl, ca: seams.ca })();
    return "valid";
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    // The endpoint refused the refresh token, or the record has none to refresh with.
    return /was refused \(HTTP (400|401|403)\)|has no refresh token/.test(message) ? "expired" : "unknown";
  }
}

/** The probe of the harnesses that have one. */
export const defaultLoginProbe = (seams: CodexLoginSeams = {}): LoginProbe => async (harness) => (harness === "codex" ? codexLogin(seams) : "unknown");
