import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { planPiRoute } from "../../../src/plugins/pi/routing";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function plan(provider: string | undefined, auth?: unknown, variables: Record<string, string> = {}) {
  const serviceDirectory = await mkdtemp(path.join(tmpdir(), "conveyor-pi-route-"));
  directories.push(serviceDirectory);
  if (auth !== undefined) await writeFile(path.join(serviceDirectory, "auth.json"), JSON.stringify(auth));
  return planPiRoute({ provider, serviceDirectory, variables });
}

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
