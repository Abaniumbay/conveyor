import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { EnvironmentChecker } from "../../src/environment/checker";
import { codexLogin } from "../../src/plugins/codex/login";
import { environmentTargets } from "../../src/environment/targets";
import { localBackend } from "../../src/execution/local";
import type { ExecutionBackend } from "../../src/execution/types";
import { load } from "../config/run-access-fixture";
import { chatgptRecord, writeLogin } from "../support/codex-login";
import { startRefreshEndpoint, type RefreshAnswer, type RefreshEndpoint } from "../support/refresh-endpoint";

const directories: string[] = [];
const endpoints: RefreshEndpoint[] = [];
afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const temporary = async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-login-"));
  directories.push(directory);
  return directory;
};
async function home(record: unknown, answer?: (n: number) => RefreshAnswer) {
  const directory = await temporary();
  await writeLogin(directory, record);
  const endpoint = await startRefreshEndpoint(answer ? (_call, n) => answer(n) : undefined);
  endpoints.push(endpoint);
  return { env: { CODEX_HOME: directory }, tokenUrl: endpoint.url, ca: endpoint.cert, endpoint };
}

describe("the login of a harness", () => {
  test("AC-23.2 a valid login passes and one whose refresh is not answered claims no expiry", async () => {
    const valid = await home(chatgptRecord("TOKEN-VALID"));
    expect(await codexLogin(valid)).toBe("valid");
    const silent = await home(chatgptRecord("TOKEN-SILENT", { expiresIn: -100 }), () => ({ reset: true }));
    expect(await codexLogin(silent)).toBe("unknown");
    const down = await home(chatgptRecord("TOKEN-DOWN", { expiresIn: -100 }), () => ({ status: 503, body: "{}" }));
    expect(await codexLogin(down)).toBe("unknown");
  });

  test("AC-23.1 AC-52.2 an expired login is reported as the login of that harness, without any token", async () => {
    const expired = await home(chatgptRecord("TOKEN-SECRET-MARKER", { expiresIn: -100, refresh: "REFRESH-SECRET-VALUE" }), () => ({ status: 401, body: "{}" }));
    expect(await codexLogin(expired)).toBe("expired");

    const config = await load({ repositories: { repo: {} }, root: { image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" } } });
    const harness = environmentTargets(config).find((target) => target.environment === "agent")!.harnesses[0]!;
    const store = await ConveyorStore.open(path.join(await temporary(), "db.sqlite"));
    const execution: ExecutionBackend = {
      ...localBackend,
      probeWorkers: () => [{ id: "w1", name: "w1", memory: { total: 8 * 1024 ** 3 } }],
      probe: async () => ({ imageId: "sha256:aaa", image: { ok: true }, sandbox: { ok: true }, servicesFailed: [], git: true, commands: {}, hosts: {}, harness: { startable: true } }),
      markUnbuilt: () => undefined,
    };
    const checker = new EnvironmentChecker({ config: () => config, checks: () => store.environmentChecks(), execution, login: async (name) => (name === harness ? codexLogin(expired) : "unknown") });
    await checker.pass();
    const problems = store.environmentChecks().openProblems("repo");
    expect(problems.map((problem) => problem.prerequisite)).toEqual([`login:${harness}`]);
    expect(problems[0]!.detail).toBe(`the ${harness} login has expired`);
    const stored = JSON.stringify([store.environmentChecks().history("repo"), problems, store.events().read({}), store.pendingPushEvents()]);
    expect(stored).not.toContain("TOKEN-SECRET-MARKER");
    expect(stored).not.toContain("REFRESH-SECRET-VALUE");
    store.close();
  });
});
