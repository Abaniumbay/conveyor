import { describe, expect, test } from "bun:test";

import { mcpServersWithheld, resolveMcpServers } from "../../src/config/mcp-servers";

import { load, rejection, type Levels, type Servers } from "./mcp-servers-fixture";

const at = { repositoryId: "repo", stageId: "implementation", agentId: "worker" };
const levelsFor: Array<[string, (servers: Servers) => Levels, string]> = [
  ["root", (servers) => ({ root: servers }), "settings.mcpServers"],
  ["repository", (servers) => ({ repositories: { repo: { servers } } }), "repositories.repo.settings.mcpServers"],
  ["stage", (servers) => ({ stages: { implementation: servers } }), "settings.mcpServers"],
  ["harness", (servers) => ({ harnesses: { claude: servers } }), "runners.claude.settings.mcpServers"],
  ["agent", (servers) => ({ agents: { worker: { servers } } }), "agents.worker.settings.mcpServers"],
];
const folders = [".serena/cache", ".serena/memories"];

describe("a server's writableFolders", () => {
  for (const [level, levels] of levelsFor) {
    test(`AC-1.1: ${level} level accepts writableFolders and the resolved server carries it`, async () => {
      const config = await load(levels({ a: { command: "a-cmd", writableFolders: folders } }));
      expect(resolveMcpServers(config, at).a).toEqual({ command: "a-cmd", args: [], env: {}, writableFolders: folders });
    });
  }

  test("AC-1.1: the later level replaces the list, an unset level keeps it, an empty list resolves to no key", async () => {
    const replaced = await load({ root: { a: { command: "a-cmd", writableFolders: folders } }, repositories: { repo: { servers: { a: { writableFolders: [".other"] } } } } });
    expect(resolveMcpServers(replaced, at).a!.writableFolders).toEqual([".other"]);
    const kept = await load({ root: { a: { command: "a-cmd", writableFolders: folders } }, repositories: { repo: { servers: { a: { args: ["x"] } } } } });
    expect(resolveMcpServers(kept, at).a!.writableFolders).toEqual(folders);
    for (const servers of [{ a: { command: "a-cmd" } }, { a: { command: "a-cmd", writableFolders: [] } }]) {
      expect("writableFolders" in resolveMcpServers(await load({ root: servers }), at).a!).toBe(false);
    }
  });

  for (const [level, levels, where] of levelsFor) {
    for (const value of [".serena/cache", [1], [""], {}]) {
      test(`AC-1.2: ${level} level reports ${JSON.stringify(value)} at the field`, async () => {
        const message = await rejection(levels({ ok: { command: "ok" }, s: { command: "x", writableFolders: value } }));
        expect(message).toContain(`${where}.s.writableFolders`);
      });
    }
  }

  test("AC-1.3: a read-only agent with readOnlyTools and a workspace-write agent both resolve the folders", async () => {
    const config = await load({
      root: { serena: { command: "serena", readOnlyTools: ["find_symbol"], enabledTools: ["find_symbol", "replace_symbol"], writableFolders: [".serena/cache"] } },
      agents: { reader: { access: "read-only" }, writer: {} },
    });
    const reader = resolveMcpServers(config, { ...at, agentId: "reader" }).serena!;
    const writer = resolveMcpServers(config, { ...at, agentId: "writer" }).serena!;
    expect(reader.writableFolders).toEqual([".serena/cache"]);
    expect(writer.writableFolders).toEqual([".serena/cache"]);
    expect(reader.enabledTools).toEqual(["find_symbol"]);
    expect(writer.enabledTools).toEqual(["find_symbol", "replace_symbol"]);
  });

  test("AC-2.1: a server withheld from a read-only agent is absent whatever its folders say", async () => {
    const config = await load({
      root: { serena: { command: "serena", enabledTools: ["find_symbol"], writableFolders: [".serena/cache"] } },
      agents: { reader: { access: "read-only" }, writer: {} },
    });
    expect(resolveMcpServers(config, { ...at, agentId: "reader" })).toEqual({});
    expect(resolveMcpServers(config, { ...at, agentId: "writer" }).serena!.writableFolders).toEqual([".serena/cache"]);
    expect(mcpServersWithheld(config)).toEqual([{ agent: "reader", server: "serena" }]);
  });

  for (const [level, levels, where] of levelsFor) {
    for (const entry of ["/etc", "/tmp/workspaces/x"]) {
      test(`AC-9.1: ${level} level rejects the absolute ${entry}`, async () => {
        const message = await rejection(levels({ s: { command: "x", writableFolders: [entry] } }));
        expect(message).toContain(`${where}.s.writableFolders`);
        expect(message).toContain(entry);
        expect(message).toContain("relative to the worktree");
      });
    }
    test(`AC-9.1: ${level} level rejects an absolute entry after a valid one`, async () => {
      const message = await rejection(levels({ s: { command: "x", writableFolders: [".ok", "/abs"] } }));
      expect(message).toContain(`${where}.s.writableFolders`);
      expect(message).toContain("/abs");
      expect(message).not.toContain(".ok:");
    });
  }

  for (const [level, levels, where] of levelsFor) {
    for (const entry of [".", "./", "./.", "a/..", "sub/../"]) {
      test(`AC-10.1: ${level} level rejects the root spelled ${JSON.stringify(entry)}`, async () => {
        const message = await rejection(levels({ s: { command: "x", writableFolders: [entry] } }));
        expect(message).toContain(`${where}.s.writableFolders`);
        expect(message).toContain("worktree root");
      });
    }
    for (const entry of ["..", "../x", "a/../../x", "./../x", ".serena/../../x"]) {
      test(`AC-11.1: ${level} level rejects ${JSON.stringify(entry)} leaving the worktree`, async () => {
        const message = await rejection(levels({ s: { command: "x", writableFolders: [entry] } }));
        expect(message).toContain(`${where}.s.writableFolders`);
        expect(message).toContain("inside the worktree");
      });
    }
  }

  test("AC-10.1 / AC-11.1: names that merely start with dots load", async () => {
    const config = await load({ root: { s: { command: "x", writableFolders: [".cache", ".serena/cache", "..cache", "x..y/z"] } } });
    expect(resolveMcpServers(config, at).s!.writableFolders).toEqual([".cache", ".serena/cache", "..cache", "x..y/z"]);
  });
});
