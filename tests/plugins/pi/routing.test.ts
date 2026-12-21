import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { exposedLoginMount, planPiRoute, relayedControlPlaneHosts, withoutWithheld } from "../../../src/plugins/pi/routing";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function plan(provider: string | undefined, auth?: unknown, variables: Record<string, string> = {}, model?: string) {
  const serviceDirectory = await mkdtemp(path.join(tmpdir(), "conveyor-pi-route-"));
  directories.push(serviceDirectory);
  if (auth !== undefined) await writeFile(path.join(serviceDirectory, "auth.json"), JSON.stringify(auth));
  return planPiRoute({ provider, model, serviceDirectory, variables });
}

describe("planPiRoute selection", () => {
  const subscription = { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000 };

  test("AC-1.10: an openai-codex/<model> name selects the subscription; other qualified names keep their former, unrouted behaviour", async () => {
    expect(await plan(undefined, { "openai-codex": subscription }, {}, "openai-codex/gpt-5")).toMatchObject({ routed: true, provider: "openai-codex" });
    expect(await plan(undefined, { openai: { type: "api_key", key: "sk" } }, {}, "openai/gpt-4o")).toEqual({ routed: false });
    expect(await plan(undefined, undefined, { ANTHROPIC_API_KEY: "k" }, "anthropic/claude")).toEqual({ routed: false });
  });

  test("AC-1.11: with neither provider nor model, the subscription is selected only when it is the service's only login", async () => {
    expect(await plan(undefined, { "openai-codex": subscription })).toMatchObject({ routed: true, provider: "openai-codex" });
    expect(await plan(undefined, { "openai-codex": subscription, openai: { type: "api_key", key: "sk" } })).toEqual({ routed: false });
    expect(await plan(undefined, { "openai-codex": subscription }, {}, "gpt-5")).toEqual({ routed: false });
  });
});

describe("planPiRoute", () => {
  test("AC-1.1: routes an API key in auth.json for openai and anthropic, each to its own upstream and header", async () => {
    const openai = await plan("openai", { openai: { type: "api_key", key: "sk-real" } });
    expect(openai).toMatchObject({ routed: true, provider: "openai", placeholderVariables: [], policy: { upstream: "https://api.openai.com/v1", credentialHeader: "authorization" } });
    const anthropic = await plan("anthropic", { anthropic: { type: "api_key", key: "sk-ant" } });
    expect(anthropic).toMatchObject({ routed: true, authHeader: true, policy: { upstream: "https://api.anthropic.com", credentialHeader: "x-api-key" } });
    if (anthropic.routed) expect(await anthropic.policy.credential()).toBe("sk-ant");
  });

  test("AC-4.1: routes a key from the environment and names the variable that holds the placeholder", async () => {
    const route = await plan("anthropic", undefined, { ANTHROPIC_API_KEY: "sk-ant-env" });
    expect(route).toMatchObject({ routed: true, placeholderVariables: ["ANTHROPIC_API_KEY"] });
    if (route.routed) expect(route.withheldVariables).toContain("ANTHROPIC_OAUTH_TOKEN");
  });

  test("AC-4.2: pi uses auth.json before the environment, so the auth.json key is relayed and the variable only withheld", async () => {
    const route = await plan("openai", { openai: { type: "api_key", key: "sk-file" } }, { OPENAI_API_KEY: "sk-env" });
    expect(route.routed).toBe(true);
    if (route.routed) {
      expect(await route.policy.credential()).toBe("sk-file");
      expect(route.placeholderVariables).toEqual([]);
      expect(route.withheldVariables).toEqual(["OPENAI_API_KEY"]);
    }
  });

  test("AC-7: a provider the relay cannot serve, another provider's subscription login, a key command or no key is not routed", async () => {
    expect(await plan("google", { google: { type: "api_key", key: "g" } }, { GEMINI_API_KEY: "g" })).toEqual({ routed: false });
    expect(await plan("openai-codex", { "openai-codex": { type: "api_key", key: "k" } })).toEqual({ routed: false });
    expect(await plan("anthropic", { anthropic: { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 } }, { ANTHROPIC_API_KEY: "k" })).toEqual({ routed: false });
    expect(await plan("openai", { openai: { type: "api_key", key: "!security find-generic-password" } })).toEqual({ routed: false });
    expect(await plan("openai")).toEqual({ routed: false });
    expect(await plan(undefined, { openai: { type: "api_key", key: "k" } })).toEqual({ routed: false });
  });
});

describe("a relayed subscription's route", () => {
  const login = { "openai-codex": { type: "oauth", access: "real-access-1", refresh: "real-refresh-1", expires: Date.now() + 3_600_000, accountId: "acct-1" } };

  async function planned(options: { provider?: string; model?: string }) {
    const serviceDirectory = await mkdtemp(path.join(tmpdir(), "conveyor-pi-route-"));
    directories.push(serviceDirectory);
    await writeFile(path.join(serviceDirectory, "auth.json"), JSON.stringify(login));
    return planPiRoute({ provider: undefined, ...options, serviceDirectory, variables: { OPENAI_API_KEY: "sk-service" } });
  }

  test("AC-1.4: a provider-qualified model selects the subscription when the runner names no provider; a bare or other one does not", async () => {
    expect((await planned({ model: "openai-codex/gpt-5.2" })).routed).toBe(true);
    expect((await planned({ provider: "openai-codex", model: "gpt-5.2" })).routed).toBe(true);
    expect(await planned({ model: "gpt-5.2" })).toEqual({ routed: false });
    expect(await planned({ model: "anthropic/claude" })).toEqual({ routed: false });
  });

  test("AC-7.1: withholds the service's OpenAI key and hands the run an account-bearing, token-shaped placeholder prefix", async () => {
    const route = await planned({ provider: "openai-codex" });
    if (!route.routed) throw new Error("expected a routed login");
    expect(route.withheldVariables).toContain("OPENAI_API_KEY");
    expect(withoutWithheld(route, { OPENAI_API_KEY: "sk-service", KEPT: "1" })).toEqual({ KEPT: "1" });
    const [, claims] = route.policy.placeholderPrefix!.split(".");
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())["https://api.openai.com/auth"].chatgpt_account_id).toBe("acct-1");
    expect(route.policy.placeholderPrefix!.endsWith(".")).toBe(true);
  });

  test("AC-1.6/AC-1.8: the subscription's relay allows only the model request and binds the account header to the login on the host", async () => {
    const route = await planned({ provider: "openai-codex" });
    if (!route.routed) throw new Error("expected a routed login");
    expect(route.policy.allow).toEqual([{ method: "POST", path: "/codex/responses" }]);
    // The token's own claim wins; a token without one gets the stored account id.
    const claimed = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url")}.s`;
    expect(route.policy.headers!(claimed)).toEqual({ "chatgpt-account-id": "acct-1" });
    expect(route.policy.headers!("opaque-token")).toEqual({ "chatgpt-account-id": "acct-1" });
  });

  test("AC-1.2: the refresh host is not a default control-plane host of a relayed subscription; explicit hosts and unrouted runs keep it", async () => {
    const route = await planned({ provider: "openai-codex" });
    const defaults = ["chatgpt.com", "auth.openai.com"];
    expect(relayedControlPlaneHosts(route, {}, defaults)).toEqual(["chatgpt.com"]);
    expect(relayedControlPlaneHosts(route, { controlPlaneHosts: defaults }, defaults)).toEqual(defaults);
    expect(relayedControlPlaneHosts({ routed: false }, {}, defaults)).toEqual(defaults);
  });

  test("AC-7.5: a bind whose source holds the login file exposes it; a narrow sibling, such as the installer's release directory, does not", () => {
    const auth = "/srv/pi/agent/auth.json";
    const bind = (flag: string, source: string) => [flag, source, source];
    expect(exposedLoginMount(auth, [...bind("--ro-bind", "/work"), ...bind("--ro-bind", "/srv/pi")])).toBe("/srv/pi");
    expect(exposedLoginMount(auth, bind("--bind", "/srv/pi/agent"))).toBe("/srv/pi/agent");
    expect(exposedLoginMount(auth, bind("--ro-bind", auth))).toBe(auth);
    expect(exposedLoginMount("/usr/share/pi/auth.json", bind("--ro-bind", "/usr"))).toBe("/usr");
    expect(exposedLoginMount(auth, [...bind("--ro-bind", "/srv/pi/agent/install/releases/1.0"), ...bind("--bind", "/srv/pi2"), "--tmpfs", "/srv/pi"])).toBeUndefined();
  });

});
