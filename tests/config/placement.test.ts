import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { remoteAgentObstacles, remoteObstacles, resolvePlacement, resolveResources } from "../../src/config/run-access";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { codexProfile } from "../../src/plugins/codex/profile";
import { piProfile } from "../../src/plugins/pi/profile";
import { load, rejection } from "./run-access-fixture";

const AT = { repositoryId: "repo", stageId: "implementation" };

describe("settings.placement", () => {
  test("is local unless a level says otherwise, and the most specific level wins", async () => {
    expect(resolvePlacement(await load({}), AT, {}).where).toBe("local");
    const root = await load({ root: { placement: "remote" } });
    expect(resolvePlacement(root, AT, {}).where).toBe("remote");
    expect(resolvePlacement(root, AT, { settings: { placement: "local" } }).where).toBe("local");
    const repository = await load({ root: { placement: "remote" }, repositories: { repo: { settings: { placement: "local" } } } });
    expect(resolvePlacement(repository, AT, {}).where).toBe("local");
    const stage = await load({ repositories: { repo: { settings: { placement: "local" } } }, stages: { implementation: { placement: "remote" } } });
    expect(resolvePlacement(stage, AT, {}).where).toBe("remote");
    expect(resolvePlacement(stage, { ...AT, stageId: "review" }, {}).where).toBe("local");
  });

  test("AC-3.1 the long form keeps only where, and labels were removed", async () => {
    const message = await rejection({ root: { placement: { where: "prefer-remote", labels: ["fast", "gpu"] } } });
    expect(message).toContain("settings.placement.labels");
    expect(message).toContain("placement labels were removed");
    expect(message).not.toContain("Invalid input");
  });

  test("AC-3.2 every level that can set placement names its own path", async () => {
    const placement = { where: "remote", labels: ["fast"] };
    const step = { id: "check", task: "script.run", with: { script: "/opt/check.ts", recovery: "replay-safe", settings: { placement } } };
    const messages = [
      await rejection({ repositories: { repo: { settings: { placement } } } }),
      await rejection({ stages: { implementation: { placement } } }),
      await rejection({ actions: [step] }, { compile: true }),
      await rejection({ root: { placement } }),
    ];
    for (const message of messages) {
      expect(message).toContain("placement.labels");
      expect(message).toContain("removed");
    }
    expect(messages[0]).toContain("repositories.repo.settings.placement.labels");
    expect(messages[3]).toContain("settings.placement.labels");
    expect(new Set(messages.map((message) => message.split("\n")[1])).size).toBe(4);
  });

  test("AC-3.3 the short values and the long form without labels still load; anything else is refused", async () => {
    for (const where of ["local", "remote", "prefer-remote"] as const) {
      expect(resolvePlacement(await load({ root: { placement: where } }), AT, {})).toEqual({ where });
    }
    expect(resolvePlacement(await load({ root: { placement: { where: "prefer-remote" } } }), AT, {})).toEqual({ where: "prefer-remote" });
    expect(await rejection({ root: { placement: "elsewhere" } })).toContain("placement");
    expect(await rejection({ root: { placement: { where: "local", labels: ["fast"] } } })).toContain("placement labels were removed");
  });

  test("a repository's local services keep its steps here", async () => {
    const config = await load({
      root: { image: { reference: "example.com/app:1" } },
      repositories: { repo: { extra: { agentEgress: { httpsHosts: [], localServices: [{ name: "database", endpoint: "127.0.0.1:5432", tcp: "127.0.0.1:5432", environment: {} }] } } } },
    });
    config.workers = { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 1, leaseMs: 6, machines: {} };
    expect(remoteObstacles(config, AT, {})).toEqual(["agentEgress.localServices are reachable only from this host (database)"]);
  });
});

describe("an agent run on a worker", () => {
  const WORKERS = { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 1, leaseMs: 6, machines: {} };
  const agent = { ...AT, agentId: "worker" };

  test("is possible for a harness that can leave this host, also when its agent has cache folders here", async () => {
    const config = await load({ root: { image: { reference: "example.com/app:1" }, writableRoots: ["/var/cache/npm"] } });
    config.workers = WORKERS;
    expect(remoteAgentObstacles(config, agent, claudeCodeProfile, {})).toEqual([]);
    expect(remoteAgentObstacles(config, agent, codexProfile, {})).toEqual([]);
  });

  test("AC-2.5 is decided per runner for pi: its login must be one the coordinator can relay, and a reason names the provider", async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), "conveyor-pi-placement-"));
    try {
      await writeFile(path.join(configDir, "auth.json"), JSON.stringify({ openai: { type: "api_key", key: "sk-test-openai" }, google: { type: "api_key", key: "g-test" } }));
      const config = await load({ root: { image: { reference: "example.com/app:1" } } });
      config.workers = WORKERS;
      config.agents.worker!.runner = "pi";
      const obstacles = (provider: string) => {
        config.runners.pi = { type: "pi", command: "pi", configDir, provider, credentialVariables: [] } as never;
        return remoteAgentObstacles(config, agent, piProfile, {});
      };
      expect(obstacles("openai")).toEqual([]);
      expect(obstacles("google")).toEqual([expect.stringContaining("the provider google cannot be routed")]);
      expect(obstacles("google")[0]).not.toContain("g-test");
      // The other harnesses answer as before, whatever the runner is.
      expect(remoteAgentObstacles(config, agent, claudeCodeProfile, {})).toEqual([]);
      expect(remoteAgentObstacles(config, agent, codexProfile, {})).toEqual([]);
    } finally {
      await rm(configDir, { recursive: true, force: true });
    }
  });

  test("is not possible with anything that exists only here, and every reason is named", async () => {
    const config = await load({ root: { toolchainPaths: ["/opt/sdk"] } });
    expect(remoteAgentObstacles(config, agent, claudeCodeProfile, { docs: { toolchainPaths: ["/opt/docs"] }, other: {} })).toEqual([
      "no worker can connect: set workers in the root configuration",
      "it has no settings.image, and a worker runs everything in containers",
      "settings.toolchainPaths names paths of this host (/opt/sdk)",
      "the toolchainPaths of the MCP server docs name paths of this host (/opt/docs)",
    ]);
  });
});

describe("settings.resources", () => {
  test("is unlimited unless a level says otherwise, and the most specific level wins as a whole", async () => {
    expect(resolveResources(await load({}), AT, {})).toEqual({ memory: undefined, cpus: undefined });
    const root = await load({ root: { resources: { memory: "4GiB", cpus: 2 } } });
    expect(resolveResources(root, AT, {})).toEqual({ memory: 4 * 1024 ** 3, cpus: 2 });
    expect(resolveResources(root, AT, { settings: { resources: { memory: "512MiB" } } })).toEqual({ memory: 512 * 1024 ** 2, cpus: undefined });
    const repository = await load({ root: { resources: { cpus: 2 } }, repositories: { repo: { settings: { resources: { cpus: 1 } } } } });
    expect(resolveResources(repository, AT, {}).cpus).toBe(1);
    const stage = await load({ repositories: { repo: { settings: { resources: { cpus: 1 } } } }, stages: { implementation: { resources: { cpus: 3 } } } });
    expect(resolveResources(stage, AT, {}).cpus).toBe(3);
    expect(resolveResources(stage, { ...AT, stageId: "review" }, {}).cpus).toBe(1);
  });
});
