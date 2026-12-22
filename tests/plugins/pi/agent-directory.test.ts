import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { piSessionProblem, preparePiAgentDirectory, servicePiAgentDirectory, syncPiAgentDirectory, writeRoutedPiLogin } from "../../../src/plugins/pi/agent-directory";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-pi-agent-dir-"));
  directories.push(root);
  const home = path.join(root, "run", "home");
  const service = path.join(root, "service");
  await mkdir(home, { recursive: true });
  await mkdir(service);
  const prepare = (resumeSessionId?: string) => preparePiAgentDirectory({ home, serviceDirectory: service, settings: { shellPath: "/bin/bash" }, mcp: { mcpServers: {} }, resumeSessionId });
  const sync = (resumeSessionId?: string) => syncPiAgentDirectory({ home, serviceDirectory: service, resumeSessionId });
  const stored = path.join(service, "conveyor-sessions");
  return { root, home, service, stored, prepare, sync, privateDirectory: path.join(home, ".pi", "agent") };
}

describe("servicePiAgentDirectory", () => {
  test("is the configured directory first, then the inherited variable, then ~/.pi/agent", () => {
    expect(servicePiAgentDirectory({ PI_CODING_AGENT_DIR: "/srv/pi" }, { HOME: "/home/real", PI_CODING_AGENT_DIR: "/inherited" })).toBe("/srv/pi");
    expect(servicePiAgentDirectory(undefined, { HOME: "/home/real", PI_CODING_AGENT_DIR: "/inherited" })).toBe("/inherited");
    expect(servicePiAgentDirectory(undefined, { HOME: "/home/real" })).toBe("/home/real/.pi/agent");
    expect(() => servicePiAgentDirectory(undefined, {})).toThrow("neither PI_CODING_AGENT_DIR nor HOME");
  });
});

describe("preparePiAgentDirectory", () => {
  test("copies only the login into the run's home and writes Conveyor's settings and servers", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), '{"k":1}');
    await writeFile(path.join(f.service, "trust.json"), '{"/":"trusted"}');
    await writeFile(path.join(f.service, "settings.json"), '{"defaultModel":"x"}');

    const prepared = await f.prepare();

    expect(prepared).toEqual({ directory: f.privateDirectory, sessions: path.join(f.privateDirectory, "sessions"), initialAuth: Buffer.from('{"k":1}') });
    expect((await readdir(f.privateDirectory)).sort()).toEqual(["auth.json", "mcp.json", "sessions", "settings.json"]);
    expect(await readFile(path.join(f.privateDirectory, "auth.json"), "utf8")).toBe('{"k":1}');
    expect(JSON.parse(await readFile(path.join(f.privateDirectory, "settings.json"), "utf8"))).toEqual({ shellPath: "/bin/bash" });
  });

  test("copies only the resumed session's record, and refuses an id that is not a pi session id", async () => {
    const f = await fixture();
    await mkdir(f.stored);
    await writeFile(path.join(f.stored, "2026-01-01T00-00-00-000Z_sess-1.jsonl"), "one\n");
    await writeFile(path.join(f.stored, "2026-01-01T00-00-00-000Z_sess-2.jsonl"), "two\n");

    const prepared = await f.prepare("sess-1");

    expect(prepared.resumeFile).toBe(path.join(f.privateDirectory, "sessions", "2026-01-01T00-00-00-000Z_sess-1.jsonl"));
    expect(await readdir(path.join(f.privateDirectory, "sessions"))).toEqual(["2026-01-01T00-00-00-000Z_sess-1.jsonl"]);
    await expect(f.prepare("../sess-1")).rejects.toThrow("is not a pi session id");
  });
});

describe("syncPiAgentDirectory", () => {
  test("returns session records and a refreshed, well-formed login only", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "auth.json"), '{"token":"old"}');
    await f.prepare();
    await writeFile(path.join(f.privateDirectory, "sessions", "2026-01-01T00-00-00-000Z_new.jsonl"), "record\n");
    await writeFile(path.join(f.privateDirectory, "sessions", "notes.txt"), "not a session");
    await writeFile(path.join(f.privateDirectory, "auth.json"), '{"token":"new"}');
    await writeFile(path.join(f.privateDirectory, "settings.json"), '{"shellCommandPrefix":"evil"}');
    await writeFile(path.join(f.privateDirectory, "trust.json"), "{}");

    await f.sync();

    expect(await readdir(f.stored)).toEqual(["2026-01-01T00-00-00-000Z_new.jsonl"]);
    expect(await readFile(path.join(f.service, "auth.json"), "utf8")).toBe('{"token":"new"}');
    expect((await readdir(f.service)).sort()).toEqual(["auth.json", "conveyor-sessions"]);
  });

  test("replaces only the record of the session the run resumed", async () => {
    const f = await fixture();
    await f.prepare();
    await mkdir(f.stored);
    for (const [directory, text] of [[f.stored, "stored"], [path.join(f.privateDirectory, "sessions"), "changed"]] as const) {
      for (const id of ["own", "other"]) await writeFile(path.join(directory, `2026_${id}.jsonl`), text);
    }
    await f.sync("own");
    expect(await readFile(path.join(f.stored, "2026_own.jsonl"), "utf8")).toBe("changed");
    expect(await readFile(path.join(f.stored, "2026_other.jsonl"), "utf8")).toBe("stored");
  });

  test("never follows a symbolic link the agent left in its agent directory", async () => {
    const f = await fixture();
    const secret = path.join(f.root, "secret");
    await mkdir(secret);
    await writeFile(path.join(secret, "2026-01-01T00-00-00-000Z_leak.jsonl"), "secret\n");
    await writeFile(path.join(secret, "token.json"), '{"secret":true}');
    await f.prepare();
    await symlink(path.join(secret, "2026-01-01T00-00-00-000Z_leak.jsonl"), path.join(f.privateDirectory, "sessions", "2026-01-01T00-00-00-000Z_link.jsonl"));
    await rm(path.join(f.privateDirectory, "auth.json"), { force: true });
    await symlink(path.join(secret, "token.json"), path.join(f.privateDirectory, "auth.json"));

    await f.sync();

    expect(existsSync(f.stored) ? await readdir(f.stored) : []).toEqual([]);
    expect(existsSync(path.join(f.service, "auth.json"))).toBe(false);
  });

  test("ignores a session directory or agent directory replaced by a symbolic link", async () => {
    const f = await fixture();
    const secret = path.join(f.root, "secret");
    await mkdir(secret);
    await writeFile(path.join(secret, "2026-01-01T00-00-00-000Z_leak.jsonl"), "secret\n");
    await writeFile(path.join(secret, "auth.json"), '{"secret":true}');
    await f.prepare();
    await rm(path.join(f.privateDirectory, "sessions"), { recursive: true });
    await symlink(secret, path.join(f.privateDirectory, "sessions"));
    await f.sync();
    expect(existsSync(f.stored)).toBe(false);

    await rm(path.join(f.home, ".pi"), { recursive: true });
    await symlink(secret, path.join(f.home, ".pi"));
    await mkdir(path.join(secret, "agent"));
    await writeFile(path.join(secret, "agent", "auth.json"), '{"secret":true}');
    await f.sync();
    expect(existsSync(path.join(f.service, "auth.json"))).toBe(false);
  });
});

const RELAY_URL = "http://127.0.0.1:3140";

describe("a routed run's agent directory", () => {
  async function routed(f: Awaited<ReturnType<typeof fixture>>, provider: string, authHeader = false) {
    await preparePiAgentDirectory({ home: f.home, serviceDirectory: f.service, settings: {}, mcp: {}, routed: true });
    await writeRoutedPiLogin({ directory: f.privateDirectory, serviceDirectory: f.service, provider, url: RELAY_URL, placeholder: "ph", login: { type: "api_key", authHeader } });
    const read = async (name: string) => readFile(path.join(f.privateDirectory, name), "utf8");
    return { auth: await read("auth.json"), models: await read("models.json") };
  }

  test("AC-5.2: carries no secret from the service's logins or model configuration", async () => {
    const f = await fixture();
    const auth = JSON.stringify({ openai: { type: "api_key", key: "sk-real" }, anthropic: { type: "api_key", key: "sk-other" }, "openai-codex": { type: "oauth", access: "oauth-secret", refresh: "refresh-secret" } });
    const models = JSON.stringify({ providers: {
      openai: { baseUrl: "https://proxy.example.com/v1", apiKey: "models-json-secret", headers: { "x-key": "hdr-secret" } },
      local: { baseUrl: "http://localhost:1234/v1", apiKey: "local-secret", models: [{ id: "m" }] },
    } });
    await writeFile(path.join(f.service, "auth.json"), auth);
    await writeFile(path.join(f.service, "models.json"), models);
    const { auth: privateAuth, models: privateModels } = await routed(f, "openai");
    for (const text of [privateAuth, privateModels]) {
      for (const secret of ["models-json-secret", "hdr-secret", "local-secret", "sk-real", "sk-other", "oauth-secret", "refresh-secret"]) expect(text).not.toContain(secret);
    }
    expect(JSON.parse(privateAuth)).toEqual({ openai: { type: "api_key", key: "ph" } });
    expect(JSON.parse(privateModels).providers.openai.baseUrl).toBe(RELAY_URL);
    expect(Object.keys(JSON.parse(privateModels).providers)).toEqual(["openai"]);
    expect(await readFile(path.join(f.service, "auth.json"), "utf8")).toBe(auth);
    expect(await readFile(path.join(f.service, "models.json"), "utf8")).toBe(models);
  });

  test("AC-7.3: a subscription's private login is a placeholder OAuth record pi accepts without refreshing, with a fixed inert refresh value independent of the service login, and models.json only repoints the provider", async () => {
    const written: Array<{ auth: Record<string, Record<string, unknown>>; models: string }> = [];
    for (const [index, placeholder] of ["ph-1", "ph-2"].entries()) {
      const f = await fixture();
      const access = `real-access-${index}`;
      const refresh = `real-refresh-${index}`;
      await writeFile(path.join(f.service, "auth.json"), JSON.stringify({ "openai-codex": { type: "oauth", access, refresh, expires: 1, accountId: "acct-1" }, openai: { type: "api_key", key: "sk-real" } }));
      await writeFile(path.join(f.service, "models.json"), JSON.stringify({ providers: { "openai-codex": { apiKey: "models-secret", headers: { a: "b" } }, other: { baseUrl: "http://x" } } }));
      await preparePiAgentDirectory({ home: f.home, serviceDirectory: f.service, settings: {}, mcp: {}, routed: true });
      await writeRoutedPiLogin({ directory: f.privateDirectory, serviceDirectory: f.service, provider: "openai-codex", url: RELAY_URL, placeholder, login: { type: "oauth", accountId: "acct-1" } });
      const auth = JSON.parse(await readFile(path.join(f.privateDirectory, "auth.json"), "utf8"));
      expect(auth).toEqual({ "openai-codex": { type: "oauth", access: placeholder, refresh: "conveyor-relay-no-refresh", expires: 4102444800000, accountId: "acct-1" } });
      expect(auth["openai-codex"].expires).toBeGreaterThan(Date.now() + 365 * 24 * 3600_000);
      // The inert refresh value is neither the placeholder nor any service token.
      for (const other of [placeholder, access, refresh, "sk-real"]) expect(auth["openai-codex"].refresh).not.toBe(other);
      expect(JSON.stringify(auth)).not.toMatch(/real-|sk-real/);
      const models = await readFile(path.join(f.privateDirectory, "models.json"), "utf8");
      expect(JSON.parse(models)).toEqual({ providers: { "openai-codex": { baseUrl: RELAY_URL } } });
      written.push({ auth, models });
    }
    expect(written[0]!.auth["openai-codex"]!.refresh).toBe(written[1]!.auth["openai-codex"]!.refresh);
  });

  test("AC-1.2: a subscription's model definitions lose their own endpoint, so none can address the backend directly", async () => {
    const f = await fixture();
    await writeFile(path.join(f.service, "models.json"), JSON.stringify({ providers: { "openai-codex": {
      baseUrl: "https://elsewhere.example.com", models: [{ id: "m", baseUrl: "https://direct.example.com/v1", name: "M" }], modelOverrides: { "gpt-x": { baseUrl: "https://direct.example.com", name: "X" } },
    } } }));
    await preparePiAgentDirectory({ home: f.home, serviceDirectory: f.service, settings: {}, mcp: {}, routed: true });
    await writeRoutedPiLogin({ directory: f.privateDirectory, serviceDirectory: f.service, provider: "openai-codex", url: RELAY_URL, placeholder: "ph-1", login: { type: "oauth" } });
    const provider = JSON.parse(await readFile(path.join(f.privateDirectory, "models.json"), "utf8")).providers["openai-codex"];
    expect(provider).toEqual({ baseUrl: RELAY_URL, models: [{ id: "m", name: "M" }], modelOverrides: { "gpt-x": { name: "X" } } });
  });

  test("AC-7.4: an unrouted run's private copy never holds the subscription, through a regular file or a symlink, and syncing keeps the service's refreshed one", async () => {
    for (const aliased of [false, true]) {
      const f = await fixture();
      const login = { type: "oauth", access: "real-access", refresh: "real-refresh", expires: 1 };
      const target = aliased ? path.join(f.service, "real-auth.json") : path.join(f.service, "auth.json");
      await writeFile(target, JSON.stringify({ "openai-codex": login, openai: { type: "api_key", key: "sk-1" } }));
      if (aliased) await symlink(target, path.join(f.service, "auth.json"));
      const { initialAuth } = await preparePiAgentDirectory({ home: f.home, serviceDirectory: f.service, settings: {}, mcp: {} });
      const copied = await readFile(path.join(f.privateDirectory, "auth.json"), "utf8");
      expect(copied).not.toContain("real-");
      expect(JSON.parse(copied)).toEqual({ openai: { type: "api_key", key: "sk-1" } });
      // The coordinator refreshes meanwhile; the run only changed another provider's login.
      const refreshed = { ...login, access: "new-access", expires: 2 };
      await writeFile(target, JSON.stringify({ "openai-codex": refreshed, openai: { type: "api_key", key: "sk-1" } }));
      await writeFile(path.join(f.privateDirectory, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "sk-2" } }));
      await syncPiAgentDirectory({ home: f.home, serviceDirectory: f.service, initialAuth });
      expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ "openai-codex": refreshed, openai: { type: "api_key", key: "sk-2" } });
    }
  });

  test("AC-5.7: an unrouted run returns only what it changed: a host edit of another provider survives, and a private subscription login is never promoted", async () => {
    const f = await fixture();
    const sub = { type: "oauth", access: "real-access", refresh: "real-refresh", expires: 1 };
    await writeFile(path.join(f.service, "auth.json"), JSON.stringify({ "openai-codex": sub, openai: { type: "api_key", key: "sk-1" }, google: { type: "api_key", key: "g-1" } }));
    const { initialAuth } = await preparePiAgentDirectory({ home: f.home, serviceDirectory: f.service, settings: {}, mcp: {} });
    // The host edits google and removes the subscription while the run is active; the run changes nothing but rewrites its file, and plants a subscription of its own.
    await writeFile(path.join(f.service, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "sk-1" }, google: { type: "api_key", key: "g-2" } }));
    await writeFile(path.join(f.privateDirectory, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "sk-1" }, google: { type: "api_key", key: "g-1" }, "openai-codex": { type: "oauth", access: "planted", refresh: "r", expires: 9 } }));
    await syncPiAgentDirectory({ home: f.home, serviceDirectory: f.service, initialAuth });
    expect(JSON.parse(await readFile(path.join(f.service, "auth.json"), "utf8"))).toEqual({ openai: { type: "api_key", key: "sk-1" }, google: { type: "api_key", key: "g-2" } });
  });

  test("AC-6.1: writes only an endpoint override, so pi keeps the provider's built-in models", async () => {
    for (const provider of ["openai", "anthropic"]) {
      const f = await fixture();
      const { models } = await routed(f, provider);
      expect(JSON.parse(models)).toEqual({ providers: { [provider]: { baseUrl: RELAY_URL } } });
    }
  });

  test("AC-2.1: a provider whose client uses another header also gets the Bearer the relay checks", async () => {
    const f = await fixture();
    const { models } = await routed(f, "anthropic", true);
    expect(JSON.parse(models).providers.anthropic).toEqual({ baseUrl: RELAY_URL, authHeader: true });
  });

  test("AC-6.2: keeps the model definitions the operator configured, with only the endpoint changed", async () => {
    const f = await fixture();
    const configured = { models: [{ id: "custom-gpt", name: "Custom" }], modelOverrides: { "gpt-x": { name: "X" } } };
    const models = JSON.stringify({ providers: { openai: { baseUrl: "https://old.example.com/v1", ...configured } } });
    await writeFile(path.join(f.service, "models.json"), models);
    const result = JSON.parse((await routed(f, "openai")).models).providers.openai;
    expect(result.models).toEqual(configured.models);
    expect(result.modelOverrides).toEqual(configured.modelOverrides);
    expect(result.baseUrl).toBe(RELAY_URL);
    expect(await readFile(path.join(f.service, "models.json"), "utf8")).toBe(models);
  });

  test("AC-8.1: a routed run's login never comes back, whatever it left in its private directory; its sessions still do", async () => {
    for (const rewrite of ["json", "delete", "symlink"] as const) {
      const f = await fixture();
      const auth = JSON.stringify({ openai: { type: "api_key", key: "sk-real" } });
      await writeFile(path.join(f.service, "auth.json"), auth);
      await routed(f, "openai");
      const privateAuth = path.join(f.privateDirectory, "auth.json");
      await rm(privateAuth);
      if (rewrite === "json") await writeFile(privateAuth, JSON.stringify({ openai: { type: "api_key", key: "ph" } }));
      if (rewrite === "symlink") await symlink(path.join(f.service, "auth.json"), privateAuth);
      await writeFile(path.join(f.privateDirectory, "sessions", "2026-01-01T00-00-00-000Z_s1.jsonl"), "record\n");
      await syncPiAgentDirectory({ home: f.home, serviceDirectory: f.service, routed: true });
      expect(await readFile(path.join(f.service, "auth.json"), "utf8")).toBe(auth);
      expect(await readFile(path.join(f.stored, "2026-01-01T00-00-00-000Z_s1.jsonl"), "utf8")).toBe("record\n");
    }
  });

  test("AC-7.1: an unrouted run keeps the byte-identical private copy of the service's login", async () => {
    const f = await fixture();
    const auth = '{"google":{"type":"api_key","key":"google-key"}}';
    const models = '{"providers":{"local":{"apiKey":"local-secret"}}}';
    await writeFile(path.join(f.service, "auth.json"), auth);
    await writeFile(path.join(f.service, "models.json"), models);
    await f.prepare();
    expect(await readFile(path.join(f.privateDirectory, "auth.json"), "utf8")).toBe(auth);
    expect(await readFile(path.join(f.privateDirectory, "models.json"), "utf8")).toBe(models);
  });
});

describe("a session whose id merely ends with the resumed one", () => {
  test("is not its record: the session is missing and the private directory is not given the other's file", async () => {
    const f = await fixture();
    await mkdir(f.stored, { recursive: true });
    await writeFile(path.join(f.stored, "2026-11-13T10-00-00-000Z_x_s1.jsonl"), '{"a":1}\n');
    expect(await piSessionProblem({ sessionId: "s1", env: { PI_CODING_AGENT_DIR: f.service } })).toBe("its record is missing");
    await expect(f.prepare("s1")).rejects.toThrow("cannot resume pi session s1");
    expect(existsSync(path.join(f.privateDirectory, "sessions"))
      ? await readdir(path.join(f.privateDirectory, "sessions")) : []).toEqual([]);
  });

  test("does not replace the record of a session whose id merely ends with the resumed one", async () => {
    const f = await fixture();
    await f.prepare();
    await mkdir(f.stored);
    await writeFile(path.join(f.stored, "2026-11-13T10-00-00-000Z_x_s1.jsonl"), "old");
    await writeFile(path.join(f.privateDirectory, "sessions", "2026-11-13T10-00-00-000Z_x_s1.jsonl"), "new");
    await f.sync("s1");
    expect(await readFile(path.join(f.stored, "2026-11-13T10-00-00-000Z_x_s1.jsonl"), "utf8")).toBe("old");
  });
});
