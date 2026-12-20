// Decides how a pi run authenticates. An API key for a provider the credential relay can serve (the
// built-in `openai` and `anthropic`, and a `openai-codex` subscription login) stays on the coordinator:
// the run's private agent directory points that provider at the relay and holds only the run's
// placeholder, and the host refreshes an expired subscription token. Any other login keeps today's
// private copy of the service's login.

import { readFile } from "node:fs/promises";
import path from "node:path";

import { piCredentialSource, readOauthLogin } from "./credential-source";
import type { CredentialRelayPolicy, EgressInput } from "../../isolation/run-network";

/** How the relay serves one provider. */
interface RelayProvider {
  /** The provider's API, which the relay forwards to. Its base path is the one pi's built-in models use. */
  upstream: string;
  /** Header the provider takes its key in. */
  credentialHeader: "authorization" | "x-api-key";
  /** The variable pi reads the provider's API key from. */
  keyVariable: string;
  /** Every variable pi would take a credential for the provider from; a routed run holds none of their values. */
  variables: readonly string[];
  /** pi's client for this provider sends its key in `x-api-key`; `authHeader` also sends it as the Bearer token the relay checks. */
  authHeader: boolean;
}

/** The provider whose subscription (OAuth) login is relayed: pi's built-in `openai-codex`, served from the ChatGPT backend. */
const SUBSCRIPTION_PROVIDER = "openai-codex";
const SUBSCRIPTION_UPSTREAM = "https://chatgpt.com/backend-api";

const RELAY_PROVIDERS: Readonly<Record<string, RelayProvider>> = {
  openai: { upstream: "https://api.openai.com/v1", credentialHeader: "authorization", keyVariable: "OPENAI_API_KEY", variables: ["OPENAI_API_KEY"], authHeader: false },
  anthropic: {
    upstream: "https://api.anthropic.com",
    credentialHeader: "x-api-key",
    keyVariable: "ANTHROPIC_API_KEY",
    variables: ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"],
    authHeader: true,
  },
};

/** Test seams: where the host forwards each provider to, and the trust anchor for it. */
export interface PiRoutingSeams {
  upstreams?: Partial<Record<string, string>>;
  ca?: string | Buffer;
  /** Where the host refreshes a subscription token. */
  refreshUrl?: string;
}

export type PiRoute =
  | {
      routed: true;
      provider: string;
      policy: CredentialRelayPolicy;
      /** The kind of login the run's placeholder stands in for. */
      login: "api_key" | "oauth";
      /** A subscription login's account id: a non-secret identity pi sends along with the token. */
      accountId?: string;
      /** Whether pi's client needs the placeholder as a Bearer token too. */
      authHeader: boolean;
      /** Variables the run's environment holds the placeholder under (the key came from the environment). */
      placeholderVariables: string[];
      /** Variables with a credential for the provider: a routed run's environment holds none of their real values. */
      withheldVariables: readonly string[];
    }
  | { routed: false };

async function readServiceFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseObject(content: string | undefined): Record<string, unknown> | undefined {
  if (content === undefined) return undefined;
  try {
    const value = JSON.parse(content) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The network a run gets: a routed run without agentEgress has the relay and nothing else. */
export function piRunNetwork(options: {
  egress: EgressInput | undefined;
  container: boolean;
  route: PiRoute;
  defaultHosts: readonly string[];
}): { egress: EgressInput | undefined; controlPlaneHosts: readonly string[] } {
  const { route } = options;
  // A container's network is the run network's holder: without a policy it only has empty allowlists.
  const egress = options.egress ?? (options.container || route.routed ? { httpsHosts: [] } : undefined);
  if (!egress || (!options.egress && route.routed)) return { egress, controlPlaneHosts: [] };
  return { egress, controlPlaneHosts: egress.controlPlaneHosts ?? options.defaultHosts };
}

/** The variables a routed run adds to what the program holds for itself and never gives its commands. */
export function routedProgramVariables(route: PiRoute): string[] {
  return route.routed ? [...route.placeholderVariables, "CONVEYOR_RELAY_URL", "CONVEYOR_RELAY_PLACEHOLDER"] : [];
}

/** A routed run's real key stays on the coordinator, wherever it came from. */
export function withoutWithheld(route: PiRoute, variables: Readonly<Record<string, string>>): Record<string, string> {
  if (!route.routed) return { ...variables };
  return Object.fromEntries(Object.entries(variables).filter(([name]) => !route.withheldVariables.includes(name)));
}

/** The key pi would use for `provider`: an `auth.json` API key first, else the provider's variable. Undefined when it cannot be relayed. */
function chooseKey(entry: unknown, served: RelayProvider, variables: Readonly<Record<string, string>>): { key: string; fromEnvironment: boolean } | undefined {
  if (entry === undefined) {
    const key = variables[served.keyVariable];
    return key ? { key, fromEnvironment: true } : undefined;
  }
  const record = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
  if (record.type !== "api_key" || typeof record.key !== "string" || !record.key || record.key.startsWith("!")) return undefined;
  return { key: record.key, fromEnvironment: false };
}

/**
 * The route of a run with `provider`. pi uses a stored `auth.json` credential before the provider's
 * environment variable (its documentation: runtime `--api-key`, then `auth.json`, then a key in
 * `models.json`, then environment variables), so the key relayed is the one pi would use. A login
 * that is not a literal API key (a subscription's OAuth entry, a `!command` key) is not routed.
 */
export async function planPiRoute(options: {
  provider: string | undefined;
  serviceDirectory: string;
  /** The variables the run would hold: the harness level's environment and the runner's `credentialVariables`. */
  variables: Readonly<Record<string, string>>;
  seams?: PiRoutingSeams | undefined;
}): Promise<PiRoute> {
  const { provider } = options;
  if (provider === SUBSCRIPTION_PROVIDER) return planSubscriptionRoute(options.serviceDirectory, options.seams);
  if (provider === undefined || !Object.hasOwn(RELAY_PROVIDERS, provider)) return { routed: false };
  const served = RELAY_PROVIDERS[provider]!;
  const entry = parseObject(await readServiceFile(path.join(options.serviceDirectory, "auth.json")))?.[provider];
  const chosen = chooseKey(entry, served, options.variables);
  if (!chosen) return { routed: false };
  const { seams } = options;
  return {
    routed: true,
    provider,
    login: "api_key",
    authHeader: served.authHeader,
    placeholderVariables: chosen.fromEnvironment ? [served.keyVariable] : [],
    withheldVariables: served.variables,
    policy: {
      upstream: seams?.upstreams?.[provider] ?? served.upstream,
      credential: () => chosen.key,
      credentialHeader: served.credentialHeader,
      ...(seams?.ca ? { ca: seams.ca } : {}),
    },
  };
}

/** The route of a run with a well-formed `openai-codex` OAuth login; the host refreshes it, the run never holds it. */
async function planSubscriptionRoute(serviceDirectory: string, seams: PiRoutingSeams | undefined): Promise<PiRoute> {
  const login = await readOauthLogin(serviceDirectory, SUBSCRIPTION_PROVIDER);
  if (!login) return { routed: false };
  const source = piCredentialSource({ serviceDirectory, provider: SUBSCRIPTION_PROVIDER, tokenUrl: seams?.refreshUrl, ca: seams?.ca });
  return {
    routed: true,
    provider: SUBSCRIPTION_PROVIDER,
    login: "oauth",
    ...(login.accountId ? { accountId: login.accountId } : {}),
    authHeader: false,
    placeholderVariables: [],
    withheldVariables: [],
    policy: {
      upstream: seams?.upstreams?.[SUBSCRIPTION_PROVIDER] ?? SUBSCRIPTION_UPSTREAM,
      credential: source,
      credentialHeader: "authorization",
      ...(seams?.ca ? { ca: seams.ca } : {}),
    },
  };
}
