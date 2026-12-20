import { describe, expect, test } from "bun:test";

import { remoteObstacles, resolvePlacement } from "../../src/config/run-access";
import { load, rejection } from "./run-access-fixture";

const AT = { repositoryId: "repo", stageId: "implementation" };

describe("settings.placement", () => {
  test("is local unless a level says otherwise, and the most specific level wins", async () => {
    expect(resolvePlacement(await load({}), AT, {})).toBe("local");
    const root = await load({ root: { placement: "remote" } });
    expect(resolvePlacement(root, AT, {})).toBe("remote");
    expect(resolvePlacement(root, AT, { settings: { placement: "local" } })).toBe("local");
    const repository = await load({ root: { placement: "remote" }, repositories: { repo: { settings: { placement: "local" } } } });
    expect(resolvePlacement(repository, AT, {})).toBe("local");
    const stage = await load({ repositories: { repo: { settings: { placement: "local" } } }, stages: { implementation: { placement: "remote" } } });
    expect(resolvePlacement(stage, AT, {})).toBe("remote");
    expect(resolvePlacement(stage, { ...AT, stageId: "review" }, {})).toBe("local");
  });

  test("any other value is refused", async () => {
    expect(await rejection({ root: { placement: "elsewhere" } })).toContain("placement");
  });

  test("a repository's local services keep its steps here", async () => {
    const config = await load({
      root: { image: { reference: "example.com/app:1" } },
      repositories: { repo: { extra: { agentEgress: { httpsHosts: [], localServices: [{ name: "database", endpoint: "127.0.0.1:5432", tcp: "127.0.0.1:5432", environment: {} }] } } } },
    });
    config.workers = { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 1, leaseMs: 6 };
    expect(remoteObstacles(config, AT, {})).toEqual(["agentEgress.localServices are reachable only from this host (database)"]);
  });
});
