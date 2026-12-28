import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PI_CODEX_CLIENT_ID, piCredentialSource } from "../../../src/plugins/pi/credential-source";
import { planPiRoute, type PiRoute } from "../../../src/plugins/pi/routing";
import { startRelayUpstream, throwawayCertificate, type RelayUpstream } from "../../support/relay-upstream";
import { until as waitUntil } from "../../support/wait";

const directories: string[] = [];
const servers: RelayUpstream[] = [];
afterEach(async () => {
  setSystemTime();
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

async function endpoint(answer: (body: string, count: number) => { status: number; body: string; delayMs?: number; gate?: Promise<unknown> }) {
  let count = 0;
  const server = await startRelayUpstream(await throwawayCertificate(), (body) => answer(body, ++count));
  servers.push(server);
  const tokens = () => server.requests.filter((request) => request.url === "/oauth/token");
  return { server, tokens, seams: { refreshUrl: `https://localhost:${server.port}/oauth/token`, ca: server.cert } };
}

/**
 * Credential sources over one login, that count each time one reads the clock. A caller reads it once when it finds the
 * token expired, just before it joins the refresh, and the refresh in flight reads it once more: `joined()` is the
 * number of callers that have joined it besides the first.
 */
function sources(directories: string[], seams: { refreshUrl: string; ca: string }) {
  let reads = 0;
  const credentials = directories.map((directory) => piCredentialSource({
    serviceDirectory: directory, provider: "openai-codex", accountId: undefined, tokenUrl: seams.refreshUrl, ca: seams.ca,
    now: () => { reads += 1; return Date.now(); },
  }));
  return { credentials, joined: () => Math.max(0, reads - 2) };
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

  test("AC-4.2: distinct sources over one file share a single refresh, for many simultaneous requests", async () => {
    const { directory } = await service({ "openai-codex": login(Date.now() - HOUR) });
    // The one answer is held until all six calls have found the old token and joined the refresh in flight: none can have seen a refreshed record.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const answers = await endpoint((_, count) => (count === 1 ? { status: 200, body: issued(), gate } : { status: 400, body: '{"error":"invalid_grant"}' }));
    const { credentials, joined } = sources([directory, directory], answers.seams);
    const first = credentials[0]!();
    await waitUntil(() => answers.tokens().length === 1);
    const others = [credentials[0]!(), credentials[0]!(), credentials[1]!(), credentials[1]!(), credentials[1]!()];
    await waitUntil(() => joined() >= others.length);
    release();
    const results = await Promise.all([first, ...others]);
    expect([...results]).toEqual(["new-access", "new-access", "new-access", "new-access", "new-access", "new-access"]);
    expect(answers.tokens()).toHaveLength(1);
  });

  test("AC-5.1/AC-6.1: the refreshed record keeps pi's login format and every other entry, written atomically with mode 0600", async () => {
    // The clock is the test's: the token is issued at this instant, so its expiry is known exactly.
    const issuedAt = Date.parse("2030-01-01T00:00:00.000Z");
    setSystemTime(new Date(issuedAt));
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
    expect(refreshed.expires).toBe(issuedAt + HOUR);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(directory)).toEqual(["auth.json"]);
  });

  test("AC-5.3: a login added and a field edited on the host while the refresh is in flight are kept", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR), note: "before" });
    // The host edit happens exactly when the token request arrives.
    const answers = await endpoint(() => {
      const current = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...current, note: "edited", "github-copilot": { type: "oauth", access: "g", refresh: "gr", expires: 1 } }));
      return { status: 200, body: issued() };
    });
    expect(await (await route(directory, answers.seams)).policy.credential()).toBe("new-access");
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after["openai-codex"]).toMatchObject({ access: "new-access", refresh: "new-refresh" });
    expect(after["github-copilot"]).toEqual({ type: "oauth", access: "g", refresh: "gr", expires: 1 });
    expect(after.note).toBe("edited");
  });

  test("AC-5.4: a newer login the host installed with the same refresh token is kept and used, not overwritten by the in-flight reply", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint(() => {
      writeFileSync(file, JSON.stringify({ "openai-codex": login(Date.now() + HOUR, { access: "host-access" }) }));
      return { status: 200, body: issued() };
    });
    expect(await (await route(directory, answers.seams)).policy.credential()).toBe("host-access");
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].access).toBe("host-access");
  });

  test("AC-5.5: pi's own auth-file lock, held by an operator's pi, delays the commit until it is released", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint(() => ({ status: 200, body: issued() }));
    await mkdir(`${file}.lock`);
    const pending = (await route(directory, answers.seams)).policy.credential();
    await waitUntil(() => answers.tokens().length > 0);
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].access).toBe("old-access");
    await rm(`${file}.lock`, { recursive: true });
    expect(await pending).toBe("new-access");
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].access).toBe("new-access");
    expect(await readdir(directory)).toEqual(["auth.json"]);
  });

  test("AC-2.3: the stored expiry alone decides: a login about to expire is still current, and a short-lived issued token is reused", async () => {
    const { directory } = await service({ "openai-codex": login(Date.now() + 20_000) });
    const answers = await endpoint(() => ({ status: 200, body: issued({ expires_in: 5 }) }));
    const { policy } = await route(directory, answers.seams);
    expect(await policy.credential()).toBe("old-access");
    expect(answers.tokens()).toHaveLength(0);
    const expired = await service({ "openai-codex": login(Date.now() - 1) });
    const short = await route(expired.directory, answers.seams);
    expect(await Promise.all([short.policy.credential(), short.policy.credential(), short.policy.credential()])).toEqual(["new-access", "new-access", "new-access"]);
    expect(answers.tokens()).toHaveLength(1);
  });

  test("AC-1.6: a login of another account than the run started with fails the request; a rotation within the account applies", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() + HOUR, { accountId: "acct-1" }) });
    const { policy, accountId } = await route(directory);
    expect(accountId).toBe("acct-1");
    await writeFile(file, JSON.stringify({ "openai-codex": login(Date.now() + HOUR, { accountId: "acct-1", access: "a2" }) }));
    expect(await policy.credential()).toBe("a2");
    await writeFile(file, JSON.stringify({ "openai-codex": login(Date.now() + HOUR, { accountId: "acct-2", access: "b1" }) }));
    await expect(Promise.resolve(policy.credential())).rejects.toThrow();
  });

  test("AC-1.7: a symlinked auth.json is routed, refreshed through the link and keeps the link", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const alias = await mkdtemp(path.join(tmpdir(), "conveyor-pi-alias-"));
    directories.push(alias);
    await symlink(file, path.join(alias, "auth.json"));
    const answers = await endpoint(() => ({ status: 200, body: issued() }));
    expect(await (await route(alias, answers.seams)).policy.credential()).toBe("new-access");
    expect((await lstat(path.join(alias, "auth.json"))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].access).toBe("new-access");
    void directory;
  });

  test("AC-8.4: an answer the relay could not use (a header-breaking token, an overflowing or missing lifetime, an empty refresh token) fails and leaves the file intact", async () => {
    const answers = [
      issued({ access_token: "bad token\nx" }), issued({ expires_in: 1e305 }), issued({ expires_in: -5 }),
      issued({ expires_in: "3600" }), issued({ refresh_token: "" }), issued({ access_token: 5 }),
    ];
    for (const body of answers) {
      const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
      const original = await readFile(file, "utf8");
      const endpointAnswer = await endpoint(() => ({ status: 200, body }));
      await expect((await route(directory, endpointAnswer.seams)).policy.credential()).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(original);
      expect(await readdir(directory)).toEqual(["auth.json"]);
    }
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

  const jwt = (account: string, tail = "sig") => `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.${tail}`;

  test("AC-4.3: two aliases of one auth file share one refresh and one lock", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const aliases: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const alias = await mkdtemp(path.join(tmpdir(), "conveyor-pi-alias-"));
      directories.push(alias);
      await symlink(file, path.join(alias, "auth.json"));
      aliases.push(alias);
    }
    // A rotating refresh token: a second request with the old one is refused.
    // The refresh is held at the endpoint until the other callers have been started.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const answers = await endpoint((_body, count) => (count === 1 ? { status: 200, body: issued(), gate } : { status: 400, body: "{}" }));
    const { credentials, joined } = sources([directory, ...aliases], answers.seams);
    const first = credentials[0]!();
    await waitUntil(() => answers.tokens().length === 1);
    const others = credentials.slice(1).map((credential) => credential());
    // The answer is held until the other callers have found the old token and joined the refresh in flight.
    await waitUntil(() => joined() >= others.length);
    open();
    expect(await Promise.all([first, ...others])).toEqual(["new-access", "new-access", "new-access"]);
    expect(answers.tokens()).toHaveLength(1);
  });

  test("AC-5.6: a lock held for longer than ten seconds, but within pi's thirty, still blocks the commit; an older one is taken over", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint(() => ({ status: 200, body: issued() }));
    await mkdir(`${file}.lock`);
    const age = (seconds: number) => utimesSync(`${file}.lock`, new Date(Date.now() - seconds * 1000), new Date(Date.now() - seconds * 1000));
    age(20);
    const pending = (await route(directory, answers.seams)).policy.credential();
    await waitUntil(() => answers.tokens().length > 0);
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].access).toBe("old-access");
    age(40);
    expect(await pending).toBe("new-access");
    expect(await readdir(directory)).toEqual(["auth.json"]);
  });

  test("AC-1.8: a stored expiry that is not finite, or a stored id contradicting the token's claim, is not a routable login", async () => {
    for (const content of [
      `{"openai-codex":{"type":"oauth","access":"a","refresh":"r","expires":1e999}}`,
      JSON.stringify({ "openai-codex": login(Date.now() + HOUR, { access: jwt("acct-1"), accountId: "acct-2" }) }),
    ]) {
      const { directory } = await service(content);
      expect(await planPiRoute({ provider: "openai-codex", serviceDirectory: directory, variables: {} })).toEqual({ routed: false });
    }
    const { directory } = await service({ "openai-codex": login(Date.now() + HOUR, { access: jwt("acct-1") }) });
    expect(await planPiRoute({ provider: "openai-codex", serviceDirectory: directory, variables: {} })).toMatchObject({ routed: true, accountId: "acct-1" });
  });

  test("AC-1.9: an auth file that stops being a regular file fails the request promptly and is not routable", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() + HOUR) });
    const { policy } = await route(directory);
    await rm(file);
    execFileSync("mkfifo", [file]);
    await expect(Promise.resolve(policy.credential())).rejects.toThrow(/not a regular file/);
    expect(await planPiRoute({ provider: "openai-codex", serviceDirectory: directory, variables: {} })).toEqual({ routed: false });
  });

  test("AC-8.5: a token of another account, or a lifetime that rounds to now, is refused and leaves the file intact", async () => {
    for (const reply of [issued({ access_token: jwt("acct-2") }), issued({ expires_in: 0.0001 })]) {
      const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR, { access: jwt("acct-1", "old"), accountId: "acct-1" }) });
      const original = await readFile(file, "utf8");
      const answers = await endpoint(() => ({ status: 200, body: reply }));
      await expect(Promise.resolve((await route(directory, answers.seams)).policy.credential())).rejects.toThrow();
      expect(await readFile(file, "utf8")).toBe(original);
    }
  });

  test("AC-8.6: a token that expires while the commit waits for the auth lock is not released, and the rotated refresh token recovers", async () => {
    const { directory, file } = await service({ "openai-codex": login(Date.now() - HOUR) });
    const answers = await endpoint((body) => (body.includes("new-refresh") ? { status: 200, body: issued({ access_token: "newer-access", expires_in: 3600 }) } : { status: 200, body: issued({ expires_in: 1 }) }));
    await mkdir(`${file}.lock`);
    // The clock is the test's: it reads the time at which the token was issued, then moves past its one second.
    let clock = Date.now();
    const stamped = Promise.withResolvers<void>();
    const credential = piCredentialSource({
      serviceDirectory: directory, provider: "openai-codex", accountId: undefined, tokenUrl: answers.seams.refreshUrl, ca: answers.seams.ca,
      now: () => { if (answers.tokens().length > 0) stamped.resolve(); return clock; },
    });
    const pending = Promise.resolve(credential());
    const settled = pending.then(() => undefined, (error: unknown) => error);
    await stamped.promise;
    clock += 2_000;
    await rm(`${file}.lock`, { recursive: true });
    expect(String(await settled)).toMatch(/expired/);
    expect(JSON.parse(await readFile(file, "utf8"))["openai-codex"].refresh).toBe("new-refresh");
    expect(await credential()).toBe("newer-access");
  });
});
