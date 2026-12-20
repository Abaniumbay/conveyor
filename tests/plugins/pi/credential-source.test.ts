import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PI_CODEX_CLIENT_ID } from "../../../src/plugins/pi/credential-source";
import { planPiRoute, type PiRoute } from "../../../src/plugins/pi/routing";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../../support/relay-upstream";

const directories: string[] = [];
const servers: RelayUpstream[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const HOUR = 3_600_000;
const login = (expires: number, extra: Record<string, unknown> = {}) => ({ type: "oauth", access: "old-access", refresh: "real-refresh-1", expires, ...extra });
const issued = (extra: Record<string, unknown> = {}) => JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600, ...extra });

async function service(auth: unknown): Promise<{ directory: string; file: string }> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-pi-source-"));
  directories.push(directory);
  const file = path.join(directory, "auth.json");
  await writeFile(file, typeof auth === "string" ? auth : JSON.stringify(auth), { mode: 0o600 });
  return { directory, file };
}

async function endpoint(answer: (body: string, count: number) => { status: number; body: string; delayMs?: number }) {
  let count = 0;
  const server = await startRelayUpstream(await throwawayCertificate(), (body) => answer(body, ++count));
  servers.push(server);
  const tokens = () => server.requests.filter((request) => request.url === "/oauth/token");
  return { server, tokens, seams: { refreshUrl: `https://localhost:${server.port}/oauth/token`, ca: server.cert } };
}

async function route(directory: string, seams?: { refreshUrl: string; ca: string }): Promise<Extract<PiRoute, { routed: true }>> {
  const planned = await planPiRoute({ provider: "openai-codex", serviceDirectory: directory, variables: {}, seams });
  if (!planned.routed) throw new Error("expected a routed subscription login");
  return planned;
}

describe("planPiRoute for the openai-codex subscription", () => {
  test("AC-1.4: routes a well-formed oauth record to the ChatGPT backend and leaves malformed or non-oauth records unrouted", async () => {
    const good = await service({ "openai-codex": login(Date.now() + HOUR) });
    const planned = await route(good.directory);
    expect(planned).toMatchObject({ provider: "openai-codex", login: "oauth", policy: { upstream: "https://chatgpt.com/backend-api", credentialHeader: "authorization" } });
    expect(await planned.policy.credential()).toBe("old-access");

    const variants: unknown[] = [
      { "openai-codex": { type: "oauth", refresh: "r", expires: Date.now() + HOUR } },
      { "openai-codex": { type: "oauth", access: "a", expires: Date.now() + HOUR } },
      { "openai-codex": { type: "api_key", key: "k" } },
      { anthropic: login(Date.now() + HOUR) },
    ];
    for (const auth of variants) {
      const { directory } = await service(auth);
      expect(await planPiRoute({ provider: "openai-codex", serviceDirectory: directory, variables: {} })).toEqual({ routed: false });
    }
    const empty = await mkdtemp(path.join(tmpdir(), "conveyor-pi-source-"));
    directories.push(empty);
    expect(await planPiRoute({ provider: "openai-codex", serviceDirectory: empty, variables: {} })).toEqual({ routed: false });
  });

  test("AC-1.5: reads the record for every request, so a login rotated on the host applies at once", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() + HOUR, { access: "a1" }) });
    const { policy } = await route(directory);
    expect(await policy.credential()).toBe("a1");
    await writeFile(file, JSON.stringify({ "openai-codex": login(Date.now() + HOUR, { access: "a2" }) }));
    expect(await policy.credential()).toBe("a2");
  });

  test("AC-2.2: the host decides from the stored expiry: a future expiry is never refreshed, a past one always is", async () => {
    for (const [offset, refreshes] of [[HOUR, 0], [10 * 60_000, 0], [-1, 1], [-HOUR, 1]] as const) {
      const { directory } = await service({ "openai-codex": login(Date.now() + offset) });
      const answers = await endpoint(() => ({ status: 200, body: issued() }));
      const { policy } = await route(directory, answers.seams);
      expect(await policy.credential()).toBe(refreshes === 0 ? "old-access" : "new-access");
      expect(answers.tokens()).toHaveLength(refreshes);
    }
  });

  test("AC-2.1/AC-3.2: refreshes with pi's form request; an answer without a refresh token keeps the old one", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint(() => ({ status: 200, body: JSON.stringify({ access_token: "new-access", expires_in: 3600 }) }));
    const { policy } = await route(directory, answers.seams);
    expect(await policy.credential()).toBe("new-access");
    expect(await policy.credential()).toBe("new-access");
    expect(answers.tokens()).toHaveLength(1);
    const form = new URLSearchParams(answers.tokens()[0]!.body);
    expect(Object.fromEntries(form)).toEqual({ grant_type: "refresh_token", refresh_token: "real-refresh-1", client_id: PI_CODEX_CLIENT_ID });
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].refresh).toBe("real-refresh-1");
  });

  test("AC-4.2: distinct routes over one file share a single refresh, for many simultaneous requests", async () => {
    const { directory } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint((_, count) => (count === 1 ? { status: 200, body: issued(), delayMs: 200 } : { status: 400, body: '{"error":"invalid_grant"}' }));
    const routes = [await route(directory, answers.seams), await route(directory, answers.seams)];
    const results = await Promise.all(routes.flatMap(({ policy }) => [policy.credential(), policy.credential(), policy.credential()]));
    expect(results).toEqual(Array(6).fill("new-access"));
    expect(answers.tokens()).toHaveLength(1);
  });

  test("AC-5.1/AC-6.1: the refreshed record keeps pi's login format and every other entry, written atomically with mode 0600", async () => {
    const before = {
      openai: { type: "api_key", key: "sk-openai-other" },
      "openai-codex": login(Date.now() - HOUR, { accountId: "acct-1", x: 1 }),
      anthropic: { type: "oauth", access: "a", refresh: "r", expires: 4102444800000 },
      extra: { anything: [1, { two: 2 }] },
    };
    const { directory, file } = await service(before);
    const answers = await endpoint(() => ({ status: 200, body: issued() }));
    await (await route(directory, answers.seams)).policy.credential();
    const after = JSON.parse(await readFile(file, "utf8"));
    const { "openai-codex": refreshed, ...others } = after;
    const { "openai-codex": _old, ...othersBefore } = before;
    expect(others).toEqual(othersBefore);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(refreshed).toMatchObject({ type: "oauth", access: "new-access", refresh: "new-refresh", accountId: "acct-1", x: 1 });
    expect(Math.abs(refreshed.expires - (Date.now() + HOUR))).toBeLessThan(10_000);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(["auth.json"]);
  });

  test("AC-5.3: a login added on the host while the refresh is in flight is kept", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint(() => ({ status: 200, body: issued(), delayMs: 300 }));
    const pending = (await route(directory, answers.seams)).policy.credential();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const current = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...current, "github-copilot": { type: "oauth", access: "g", refresh: "gr", expires: 1 } }));
    expect(await pending).toBe("new-access");
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after["openai-codex"].access).toBe("new-access");
    expect(after["github-copilot"]).toEqual({ type: "oauth", access: "g", refresh: "gr", expires: 1 });
  });

  test("AC-8.2: a refusal fails without leaking, leaves the file untouched and is not sticky", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const original = await readFile(file, "utf8");
    const answers = await endpoint((_, count) => (count === 1 ? { status: 400, body: '{"error":"invalid_grant-secret-text"}' } : { status: 200, body: issued() }));
    const { policy } = await route(directory, answers.seams);
    const failure = await Promise.resolve(policy.credential()).then(() => undefined, (error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    for (const secret of ["real-refresh-1", "old-access", "invalid_grant-secret-text"]) expect(failure!.message).not.toContain(secret);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(await readdir(directory)).toEqual(["auth.json"]);
    expect(await policy.credential()).toBe("new-access");
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].access).toBe("new-access");
  });

  test("AC-8.1: a refusal, an error status, an answer without an access token and a non-JSON answer all fail the request", async () => {
    const answers = [{ status: 401, body: "{}" }, { status: 500, body: "boom" }, { status: 200, body: "{}" }, { status: 200, body: "not json" }, { status: 200, body: JSON.stringify({ access_token: "x" }) }];
    for (const answer of answers) {
      const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
      const original = await readFile(file, "utf8");
      const endpointAnswer = await endpoint(() => answer);
      await expect((await route(directory, endpointAnswer.seams)).policy.credential()).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(original);
    }
  });
});
