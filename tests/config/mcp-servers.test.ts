import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import path from "node:path";

import { resolveMcpServers } from "../../src/config/mcp-servers";
import { resolveFilesystemPath } from "../../src/core/paths";

import { load, rejection, type Levels, type Servers } from "./mcp-servers-fixture";

const at = { repositoryId: "repo", stageId: "implementation", agentId: "worker" };

describe("settings.mcpServers is accepted at every level", () => {
  const full = { command: "a-cmd", args: ["x"], env: { K: "v" }, startupTimeoutSec: 30, enabledTools: ["t1"], gitExclude: [".a/"] };

  test("AC-1.1: full definitions, partial definitions and false load as written at each level, and no level reaches the harness settings", async () => {
    const config = await load({
      root: { a: full },
      repositories: { repo: { servers: { a: { enabledTools: ["t2"] }, b: false } } },
      stages: { implementation: { a: { args: ["y"] } } },
      harnesses: { claude: { a: { startupTimeoutSec: 5 } } },
      agents: { worker: { servers: { c: { command: "c-cmd" } } } },
    });
    expect(config.settings.mcpServers).toEqual({ a: full });
    expect(config.repositories.repo!.settings.mcpServers).toEqual({ a: { enabledTools: ["t2"] }, b: false });
    const stage = config.pipelines.repo!.stages.find((candidate) => candidate.id === "implementation")!;
    expect("settings" in stage && stage.settings.mcpServers).toEqual({ a: { args: ["y"] } });
    expect((config.runners.claude as { mcpServers?: unknown }).mcpServers).toEqual({ a: { startupTimeoutSec: 5 } });
    expect(config.agents.worker!.mcpServers).toEqual({ c: { command: "c-cmd" } });
    expect(config.agents.worker!.harnessSettings).toEqual({});
  });

  const bad: Array<[string, unknown, string]> = [
    ["conveyor", { command: "x" }, "reserved"],
    ["bad name", { command: "x" }, "plain server name"],
    ["s", { command: "" }, "command"],
    ["s", { command: "x", enabledTools: [] }, "enabledTools"],
    ["s", { command: "x", bogus: 1 }, "bogus"],
    ["s", true, "Invalid input"],
    ["s", { command: "x", env: { "bad-name": "v" } }, "bad-name"],
  ];
  const place: Array<[string, (servers: Servers) => Levels, string]> = [
    ["root", (servers) => ({ root: servers }), "settings.mcpServers"],
    ["repository", (servers) => ({ repositories: { sample: { servers } } }), "repositories.sample.settings.mcpServers"],
    ["stage", (servers) => ({ stages: { implementation: servers } }), "settings.mcpServers"],
    ["harness", (servers) => ({ harnesses: { claude: servers } }), "runners.claude.settings.mcpServers"],
    ["agent", (servers) => ({ agents: { worker: { servers } } }), "agents.worker.settings.mcpServers"],
  ];
  for (const [level, levels, where] of place) {
    for (const [name, value, reason] of bad) {
      test(`AC-1.2: ${level} level rejects ${name} ${JSON.stringify(value)}`, async () => {
        const message = await rejection(levels({ ok: { command: "fine" }, [name]: value }));
        expect(message).toContain(`${where}.${name}`);
        expect(message).toContain(reason);
      });
    }
  }

  test("AC-1.3: env values are home-expanded and path-resolved at every level", async () => {
    const env = { SERENA_HOME: "~/.serena" };
    const config = await load({ root: { a: { command: "a", env } }, repositories: { repo: { servers: { b: { command: "b", env } } } } });
    const expected = resolveFilesystemPath(path.join(homedir(), ".serena"));
    expect((config.settings.mcpServers!.a as { env: Record<string, string> }).env.SERENA_HOME).toBe(expected);
    expect((config.repositories.repo!.settings.mcpServers!.b as { env: Record<string, string> }).env.SERENA_HOME).toBe(expected);
  });
});

describe("the one resolver", () => {
  test("AC-2.1: a root server resolves for every repository, stage and agent", async () => {
    const config = await load({
      root: { helper: { command: "helper", args: ["--root"], env: { A: "1" } } },
      repositories: { one: { stages: ["implementation"] }, two: { stages: ["review"] } },
      agents: { worker: {}, other: { harness: "codex" } },
    });
    for (const [repositoryId, stageId] of [["one", "implementation"], ["two", "review"], ["one", undefined]] as const) {
      for (const agentId of ["worker", "other"]) {
        expect(resolveMcpServers(config, { repositoryId, stageId, agentId })).toEqual({ helper: { command: "helper", args: ["--root"], env: { A: "1" } } });
      }
    }
  });

  test("AC-3.1: a repository server resolves only for that repository", async () => {
    const config = await load({
      root: { shared: { command: "shared" } },
      repositories: { one: { servers: { "only-one": { command: "x" } } }, two: {} },
    });
    expect(resolveMcpServers(config, { repositoryId: "one", stageId: "review", agentId: "worker" })["only-one"]).toMatchObject({ command: "x" });
    for (const repositoryId of ["two", undefined]) {
      expect(resolveMcpServers(config, { repositoryId, stageId: "review", agentId: "worker" })).toEqual({ shared: { command: "shared", args: [], env: {} } });
    }
  });

  test("AC-4.1: a stage server resolves only for that stage", async () => {
    const config = await load({ stages: { review: { lint: { command: "lint" } } } });
    expect(Object.keys(resolveMcpServers(config, { ...at, stageId: "review" }))).toEqual(["lint"]);
    expect(resolveMcpServers(config, at)).toEqual({});
    expect(resolveMcpServers(config, { ...at, stageId: undefined })).toEqual({});
  });

  test("AC-5.1: a partial changes only the fields it sets, level by level", async () => {
    const root = { serena: { command: "serena", args: ["a"], startupTimeoutSec: 60, enabledTools: ["t1", "t2"] } };
    const repository = { serena: { enabledTools: ["t3"] } };
    const stage = { serena: { args: ["b", "c"] } };
    const harness = { serena: { startupTimeoutSec: 5 } };
    const agent = { serena: { enabledTools: ["t4"] } };
    const resolve = async (levels: Levels) => resolveMcpServers(await load(levels), at).serena;
    expect(await resolve({ root, repositories: { repo: { servers: repository } } })).toEqual({ command: "serena", args: ["a"], env: {}, startupTimeoutSec: 60, enabledTools: ["t3"] });
    expect(await resolve({ root, repositories: { repo: { servers: repository } }, stages: { implementation: stage } })).toEqual({ command: "serena", args: ["b", "c"], env: {}, startupTimeoutSec: 60, enabledTools: ["t3"] });
    expect(await resolve({ root, repositories: { repo: { servers: repository } }, stages: { implementation: stage }, harnesses: { claude: harness } })).toEqual({ command: "serena", args: ["b", "c"], env: {}, startupTimeoutSec: 5, enabledTools: ["t3"] });
    expect(await resolve({ root, repositories: { repo: { servers: repository } }, stages: { implementation: stage }, harnesses: { claude: harness }, agents: { worker: { servers: agent } } }))
      .toEqual({ command: "serena", args: ["b", "c"], env: {}, startupTimeoutSec: 5, enabledTools: ["t4"] });
  });

  test("AC-5.3: partials at every level over a server a level above defines load", async () => {
    const config = await load({
      root: { helper: { command: "helper" } },
      repositories: { repo: { servers: { helper: { enabledTools: ["a"] } } } },
      stages: { implementation: { helper: { args: ["b"] } } },
      harnesses: { claude: { helper: { enabledTools: ["c"] } } },
      agents: { worker: { servers: { helper: { args: ["d"] } } } },
    });
    expect(resolveMcpServers(config, at).helper).toMatchObject({ command: "helper", args: ["d"], enabledTools: ["c"] });
  });

  test("AC-6.1: false removes a server below its level only", async () => {
    const root = { a: { command: "a" }, b: { command: "b" }, c: { command: "c" } };
    const config = await load({
      root,
      repositories: { one: { servers: { a: false } }, two: {} },
      stages: { review: { b: false } },
      harnesses: { claude: { c: false, nobody: false } },
      agents: { worker: {}, other: { harness: "codex" } },
    });
    const names = (repositoryId: string, stageId: string, agentId: string) => Object.keys(resolveMcpServers(config, { repositoryId, stageId, agentId })).sort();
    expect(names("one", "review", "worker")).toEqual([]);
    expect(names("two", "review", "worker")).toEqual(["a"]);
    expect(names("one", "implementation", "other")).toEqual(["b", "c"]);
    expect(names("two", "implementation", "other")).toEqual(["a", "b", "c"]);
  });

  test("AC-7.1: the last level in the order root, repository, stage, harness, agent wins whatever the written order", async () => {
    const defined = (command: string) => ({ x: { command } });
    const levels: Levels = {
      agents: { worker: { servers: defined("a") } },
      harnesses: { claude: defined("h") },
      stages: { implementation: defined("s") },
      repositories: { repo: { servers: defined("p") } },
      root: defined("r"),
    };
    const command = async (levels: Levels) => resolveMcpServers(await load(levels), at).x?.command;
    expect(await command(levels)).toBe("a");
    delete levels.agents;
    expect(await command(levels)).toBe("h");
    delete levels.harnesses;
    expect(await command(levels)).toBe("s");
    delete levels.stages;
    expect(await command(levels)).toBe("p");
    delete levels.repositories;
    expect(await command(levels)).toBe("r");
  });

  test("AC-7.2: an agent definition applies after a repository's false and keeps nothing of the root's", async () => {
    const config = await load({
      root: { x: { command: "root-x", args: ["r"] } },
      repositories: { repo: { servers: { x: false } } },
      agents: { worker: { servers: { x: { command: "agent-x" } } }, other: {} },
    });
    expect(resolveMcpServers(config, at).x).toEqual({ command: "agent-x", args: [], env: {} });
    expect(resolveMcpServers(config, { ...at, agentId: "other" }).x).toBeUndefined();
    const variant = await load({
      root: { x: { command: "root-x", args: ["r"] } },
      stages: { implementation: { x: false } },
      harnesses: { claude: { x: { command: "harness-x" } } },
    });
    expect(resolveMcpServers(variant, at).x).toEqual({ command: "harness-x", args: [], env: {} });
  });

  test("AC-9.1/9.3: the deprecated agents.<id>.mcpServers is the agent level, after a repository's false", async () => {
    const serena = { command: "serena", args: ["--project-from-cwd"], env: { SERENA_HOME: "~/.serena" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"], gitExclude: [".serena/"] };
    const expected = { serena: { ...serena, env: { SERENA_HOME: resolveFilesystemPath(path.join(homedir(), ".serena")) } } };
    const deprecated = await load({ agents: { worker: { legacy: { serena } } } });
    const current = await load({ agents: { worker: { servers: { serena } } } });
    expect(resolveMcpServers(deprecated, at)).toEqual(expected);
    expect(resolveMcpServers(current, at)).toEqual(expected);
    const afterFalse = await load({ repositories: { repo: { servers: { serena: false } } }, agents: { worker: { legacy: { serena } } } });
    expect(resolveMcpServers(afterFalse, at)).toEqual(expected);
    expect(resolveMcpServers(await load({}), at)).toEqual({});
  });
});

describe("a server without a command is a configuration error", () => {
  const partial = { helper: { enabledTools: ["find_symbol"] } };
  const levels: Array<[string, Levels, string]> = [
    ["root", { root: partial }, "settings.mcpServers.helper"],
    ["repository", { repositories: { sample: { servers: partial } } }, "repositories.sample.settings.mcpServers.helper"],
    ["stage", { stages: { review: partial } }, "pipelines.repo.stages.1.settings.mcpServers.helper"],
    ["harness", { harnesses: { claude: partial } }, "runners.claude.settings.mcpServers.helper"],
    ["agent", { agents: { worker: { servers: partial } } }, "agents.worker.settings.mcpServers.helper"],
  ];
  for (const [level, config, where] of levels) {
    test(`AC-8.1: the ${level} level is named`, async () => {
      const message = await rejection({ repositories: { sample: {}, ...(level === "stage" ? { repo: {} } : {}) }, ...config });
      expect(message).toContain(where);
      expect(message).toContain("no command");
    });
  }

  test("AC-8.3: a partial that only meets a false is an error, and a later full definition fixes it", async () => {
    const levels: Levels = {
      root: { helper: { command: "helper" } },
      repositories: { repo: { servers: { helper: false } } },
      stages: { implementation: { helper: { enabledTools: ["x"] } } },
    };
    const message = await rejection(levels);
    expect(message).toContain("pipelines.repo.stages.0.settings.mcpServers.helper");
    expect(message).toContain("no command");
    const config = await load({ ...levels, agents: { worker: { servers: { helper: { command: "agent-helper" } } } } });
    expect(resolveMcpServers(config, at).helper).toMatchObject({ command: "agent-helper" });
  });

  test("AC-8.5: only the stages an agent runs in are checked: a partial over a stage's command loads when the agent runs only there", async () => {
    const levels: Levels = {
      repositories: { repo: { stages: ["implementation"] } },
      stages: { implementation: { helper: { command: "helper" } } },
      agents: { worker: { servers: { helper: { enabledTools: ["find_symbol"] } } } },
    };
    const config = await load(levels);
    expect(resolveMcpServers(config, at).helper).toMatchObject({ command: "helper", enabledTools: ["find_symbol"] });
  });

  test("AC-8.5: the same partial is rejected, naming the agent level, when the agent also runs in a stage that does not define the command", async () => {
    const message = await rejection({
      repositories: { repo: { stages: ["implementation", "review"] } },
      stages: { implementation: { helper: { command: "helper" } } },
      agents: { worker: { servers: { helper: { enabledTools: ["find_symbol"] } } } },
    });
    expect(message).toContain("agents.worker.settings.mcpServers.helper");
    expect(message).toContain("no command");
  });

  test("AC-8.4: only the repository that leaves a server without a command is named", async () => {
    const message = await rejection({
      root: { defined: { command: "defined" } },
      repositories: { good: { servers: { defined: { enabledTools: ["x"] } } }, bad: { servers: { nobody: { args: ["x"] } } } },
    });
    expect(message).toContain("repositories.bad.settings.mcpServers.nobody");
    expect(message).not.toContain("repositories.good");
    expect(message.match(/nobody/g)).toHaveLength(2);
  });
});

describe("the deprecated agents.<id>.mcpServers", () => {
  test("AC-9.2: warns naming the agent and the replacement; the current name does not", async () => {
    const serena = { command: "serena" };
    expect((await load({ agents: { worker: { legacy: { serena } } } })).warnings)
      .toContain("agent mcpServers is deprecated, used by worker: move it to the agent's settings.mcpServers (same names and values)");
    expect((await load({ agents: { worker: { servers: { serena } } } })).warnings!.filter((warning) => warning.startsWith("agent "))).toEqual([]);
  });

  test("AC-10.1: both names together are rejected", async () => {
    const message = await rejection({ agents: { worker: { legacy: { a: { command: "x" } }, servers: { b: { command: "y" } } } } });
    expect(message).toContain("agents.worker.mcpServers");
    expect(message).toContain('is the deprecated name of settings.mcpServers: set only "settings.mcpServers"');
  });
});
