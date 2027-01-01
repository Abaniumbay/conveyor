import { afterEach, describe, expect, test } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import http from "node:http";
import path from "node:path";

import { startCredentialRelay, type CredentialRelayOptions } from "../../src/isolation/credential-relay";
import { MAX_SOCKET_PATH, startRunNetwork } from "../../src/isolation/run-network";
import type { AgentContainer } from "../../src/isolation/agent-container";
import { fakeEngines, IMAGE } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../support/relay-upstream";
import { until as waitUntil } from "../support/wait";

const PLACEHOLDER = "placeholder-for-this-run-0123456789abcdef";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A container over the fake engines: the run network's holder starts in it. */
async function containerOf(): Promise<AgentContainer> {
  await fakeEngines(cleanups);
  return { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 30_000, readyTimeoutMs: 30_000, stateLocations: [] };
}

async function directory(): Promise<string> {
  const dir = await shortTemporaryDirectory("conveyor-relay-", { socketPath: "relay.sock" });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function upstream(certificate?: Awaited<ReturnType<typeof throwawayCertificate>>): Promise<RelayUpstream> {
  const server = await startRelayUpstream(certificate);
  cleanups.push(() => server.close());
  return server;
}

async function relay(dir: string, options: Partial<CredentialRelayOptions> & Pick<CredentialRelayOptions, "upstream">) {
  const started = await startCredentialRelay({ socketPath: path.join(dir, "relay.sock"), credential: () => "real-secret-1", placeholder: PLACEHOLDER, ...options });
  cleanups.push(() => started.close());
  return started;
}

function send(socketPath: string, requestPath: string, headers: Record<string, string> = { authorization: `Bearer ${PLACEHOLDER}` }): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: requestPath, method: "GET", headers }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    request.end();
  });
}

describe("credential relay over a real socket", () => {
  test("an upstream certificate outside the relay's trust gets 502 and no request or credential reaches it", async () => {
    const dir = await directory();
    const untrusted = await upstream();
    const other = await throwawayCertificate();
    const started = await relay(dir, { upstream: `https://localhost:${untrusted.port}/v1`, ca: other.cert });
    const answer = await send(started.socketPath, "/models");
    expect(answer.status).toBe(502);
    expect(untrusted.requests).toEqual([]);
  });

  test("an http:// upstream base URL is refused by name and leaves no socket behind", async () => {
    const dir = await directory();
    await expect(startCredentialRelay({
      socketPath: path.join(dir, "relay.sock"), upstream: "http://localhost:9/v1", credential: () => "x", placeholder: PLACEHOLDER,
    })).rejects.toThrow("http://localhost:9/v1");
    expect(await readdir(dir)).toEqual([]);
  });

  test.each([
    ["throws", () => { throw new Error("vault down: real-secret-1"); }],
    ["returns an empty string", () => ""],
  ])("a credential source that %s is not forwarded and leaks nothing, and the relay recovers", async (_name, failing) => {
    const dir = await directory();
    const server = await upstream();
    let source: () => string = failing;
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert, credential: () => source() });
    const failed = await send(started.socketPath, "/models");
    expect([502, 503]).toContain(failed.status);
    expect(failed.body).not.toContain("real-secret-1");
    expect(failed.body).not.toContain("vault");
    expect(server.requests).toEqual([]);
    source = () => "real-secret-1";
    expect((await send(started.socketPath, "/models")).status).toBe(200);
    expect(server.requests[0]?.headers.authorization).toBe("Bearer real-secret-1");
  });

  test("closing the relay aborts a request in flight and drops the upstream connection", async () => {
    const dir = await directory();
    const server = await upstream();
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert });
    const pending = send(started.socketPath, "/slow").then(() => "answered", () => "destroyed");
    await waitUntil(() => server.requests.length !== 0);
    expect(server.requests).toHaveLength(1);
    await started.close();
    expect(await pending).toBe("destroyed");
    await waitUntil(() => !(server.open() > 0));
    expect(server.open()).toBe(0);
  });
});

describe("credential relay base path", () => {
  test.each(["/..%2fadmin", "/a/..%2f..%2fadmin", "/x%5c..%5cadmin", "/%2e%2e/admin", "/a/%2E%2E%2Fadmin", "/..\\admin"])("%s is refused and never reaches the upstream", async (requestPath) => {
    const dir = await directory();
    const server = await upstream();
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert });
    const answer = await send(started.socketPath, requestPath);
    expect(answer.status).toBe(400);
    expect(server.requests).toEqual([]);
  });
});

describe("startRunNetwork with a relay that cannot start", () => {
  test("a socket path that is too long is refused and nothing is left behind", async () => {
    const dir = await directory();
    const long = path.join(dir, "x".repeat(MAX_SOCKET_PATH));
    await expect(startRunNetwork({
      container: await containerOf(),
      directory: long,
      policy: { httpsHosts: [], controlPlaneHosts: [], relay: { upstream: "https://localhost:1/v1", credential: () => "x" } },
    })).rejects.toThrow("longer than");
    expect(await readdir(dir)).toEqual([]);
  });

  test.each(["not a url", "http://localhost:9/v1"])("the upstream %p is refused, earlier proxies are closed and no socket file remains", async (bad) => {
    const dir = await directory();
    const run = path.join(dir, "n");
    await expect(startRunNetwork({
      container: await containerOf(),
      directory: run,
      policy: { httpsHosts: [], controlPlaneHosts: [], relay: { upstream: bad, credential: () => "x" } },
    })).rejects.toThrow(bad);
    expect((await readdir(run)).filter((name) => name.endsWith(".sock"))).toEqual([]);
  });
});

/** Sends `method path` with `headers` (a value may be an array: the header is sent twice). */
function sendRaw(socketPath: string, method: string, requestPath: string, headers: Record<string, string | string[]>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: requestPath, method, headers }, (response) => {
      let body = "";
      response.on("data", (chunk) => (body += chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
    });
    request.on("error", reject);
    request.end(method === "GET" ? undefined : "{}");
  });
}
const bearer = (value: string): Record<string, string> => ({ authorization: `Bearer ${value}` });

describe("credential relay method and path limit", () => {
  const ALLOWED = [{ method: "POST", path: "/codex/responses" }];

  test("AC-1.6: only the allowed method and exact path is forwarded; everything else is 403 before the credential is read; the placeholder is checked first", async () => {
    const dir = await directory();
    const server = await upstream();
    let resolved = 0;
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/base`, ca: server.cert, allow: ALLOWED, credential: () => { resolved += 1; return "real-secret-1"; } });
    for (const target of ["/codex/responses", "/codex/responses?stream=1"]) {
      expect((await sendRaw(started.socketPath, "POST", target, bearer(PLACEHOLDER))).status).toBe(200);
    }
    expect(server.requests.map((request) => `${request.method} ${request.url}`)).toEqual(["POST /base/codex/responses", "POST /base/codex/responses?stream=1"]);
    for (const request of server.requests) expect(request.headers.authorization).toBe("Bearer real-secret-1");
    const forwarded = server.requests.length;
    expect(resolved).toBe(2);
    const refused: Array<[string, string]> = [
      ["GET", "/codex/responses"], ["PUT", "/codex/responses"], ["DELETE", "/codex/responses"], ["PATCH", "/codex/responses"],
      ["POST", "/codex/responses/extra"], ["POST", "/codex"], ["POST", "/me"], ["POST", "/wham/usage"],
      ["POST", "/codex/%2e%2e/me"], ["POST", "/codex/responses/../me"],
    ];
    for (const [method, target] of refused) {
      const answer = await sendRaw(started.socketPath, method, target, bearer(PLACEHOLDER));
      expect({ target, method, status: answer.status, body: answer.body }).toEqual({ target, method, status: 403, body: "forbidden" });
    }
    expect(resolved).toBe(2);
    expect(server.requests).toHaveLength(forwarded);
    // The placeholder is checked first: a wrong one on a disallowed path is still 401.
    expect((await sendRaw(started.socketPath, "GET", "/me", bearer("wrong"))).status).toBe(401);
    expect((await sendRaw(started.socketPath, "GET", "/me", {})).status).toBe(401);
    expect(resolved).toBe(2);
  });

  test("AC-1.6: a relay without a limit forwards any method and path as before", async () => {
    const dir = await directory();
    const server = await upstream();
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert });
    expect((await sendRaw(started.socketPath, "GET", "/anything", bearer(PLACEHOLDER))).status).toBe(200);
    expect((await sendRaw(started.socketPath, "POST", "/anything/else", bearer(PLACEHOLDER))).status).toBe(200);
    expect(server.requests.map((request) => `${request.method} ${request.url}`)).toEqual(["GET /v1/anything", "POST /v1/anything/else"]);
  });
});

describe("credential relay host-set headers", () => {
  const headers = (credential: string) => ({ "chatgpt-account-id": `acct-of-${credential}` });

  test("AC-1.8: the host sets the header from the resolved credential, whatever the sandbox sends, and a rotated credential changes both together", async () => {
    const dir = await directory();
    const server = await upstream();
    let current = "tok-1";
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert, credential: () => current, headers });
    const attempts: Array<Record<string, string | string[]>> = [
      { "chatgpt-account-id": "attacker" }, { "ChatGPT-Account-Id": "attacker" }, { "chatgpt-account-id": ["attacker", "attacker-2"] }, { "chatgpt-account-id": "attacker", "ChatGPT-Account-Id": "attacker-3" }, {},
    ];
    for (const extra of attempts) {
      expect((await sendRaw(started.socketPath, "POST", "/x", { ...bearer(PLACEHOLDER), "content-type": "application/json", ...extra })).status).toBe(200);
    }
    current = "tok-2";
    expect((await sendRaw(started.socketPath, "POST", "/x", { ...bearer(PLACEHOLDER), "chatgpt-account-id": "attacker" })).status).toBe(200);
    expect(server.requests).toHaveLength(6);
    server.requests.forEach((request, index) => {
      const token = index < 5 ? "tok-1" : "tok-2";
      expect(request.headers["chatgpt-account-id"]).toBe(`acct-of-${token}`);
      expect(request.headers.authorization).toBe(`Bearer ${token}`);
      expect(JSON.stringify(request.headers)).not.toContain("attacker");
    });
    expect(server.requests[0]!.headers["content-type"]).toBe("application/json");
  });

  test("AC-1.8: without host headers the sandbox's headers are forwarded as before", async () => {
    const dir = await directory();
    const server = await upstream();
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert });
    await sendRaw(started.socketPath, "POST", "/x", { ...bearer(PLACEHOLDER), "content-type": "application/json", "chatgpt-account-id": "sandbox" });
    expect(server.requests[0]!.headers).toMatchObject({ "content-type": "application/json", "chatgpt-account-id": "sandbox", authorization: "Bearer real-secret-1" });
  });

  test("a header function that throws fails the request closed without forwarding", async () => {
    const dir = await directory();
    const server = await upstream();
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert, headers: () => { throw new Error("no account"); } });
    expect((await sendRaw(started.socketPath, "POST", "/x", bearer(PLACEHOLDER))).status).toBe(502);
    expect(server.requests).toEqual([]);
  });
});

describe("a relay placeholder's shape", () => {
  async function placeholderOf(policy: { placeholderPrefix?: string }): Promise<string> {
    const dir = await directory();
    const network = await startRunNetwork({ container: await containerOf(), directory: path.join(dir, "n"), policy: { httpsHosts: [], controlPlaneHosts: [], relay: { upstream: "https://localhost:1/v1", credential: () => "x", ...policy } } });
    cleanups.push(() => network.close());
    return network.relay!.placeholder;
  }

  test("AC-7.4: a prefixed placeholder starts with its prefix then random base64url, differs per run, and decodes as pi's client does; unprefixed ones stay opaque", async () => {
    const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url");
    const prefix = `${Buffer.from("{}").toString("base64url")}.${claims}.`;
    const first = await placeholderOf({ placeholderPrefix: prefix });
    const second = await placeholderOf({ placeholderPrefix: prefix });
    for (const placeholder of [first, second]) {
      expect(placeholder.startsWith(prefix)).toBe(true);
      expect(placeholder.slice(prefix.length)).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      // pi's client: take the middle segment, base64url to base64, then atob.
      const decoded = JSON.parse(atob(placeholder.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
      expect(decoded["https://api.openai.com/auth"].chatgpt_account_id).toBe("acct-1");
    }
    expect(first).not.toBe(second);
    expect(await placeholderOf({})).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("AC-7.4: the relay accepts only the exact prefixed placeholder", async () => {
    const dir = await directory();
    const server = await upstream();
    const prefix = "aGVhZA.Y2xhaW1z.";
    const placeholder = `${prefix}${"r".repeat(43)}`;
    const started = await relay(dir, { upstream: `https://localhost:${server.port}/v1`, ca: server.cert, placeholder });
    for (const wrong of [prefix, placeholder.slice(0, -1), `${prefix}${"s".repeat(43)}`]) {
      expect((await sendRaw(started.socketPath, "POST", "/x", bearer(wrong))).status).toBe(401);
    }
    expect((await sendRaw(started.socketPath, "POST", "/x", bearer(placeholder))).status).toBe(200);
    expect(server.requests).toHaveLength(1);
  });
});
