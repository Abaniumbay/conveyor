import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

describe("docs/configuration.md", () => {
  test("documents the shell field, its default, its Claude Code effect and the Codex error", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    expect(text).toContain("`shell` (default `true`)");
    expect(text).toContain("a Claude Code agent is launched without `Bash` in both `--tools` and `--allowedTools`");
    expect(text).toContain("Codex reaches files only through its shell, so `shell: false` on a Codex agent fails `config check`");
  });
});

describe("docs/configuration.md MCP servers", () => {
  test("AC-11.1: documents settings.mcpServers, the merge order, last level wins and agent after a repository's false", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    expect(text).toContain("`settings.mcpServers`");
    expect(text).toMatch(/root, repository, stage, harness,? (and )?agent/);
    expect(text).toContain("The last level naming a server wins");
    expect(text).toMatch(/agent[^.]*after[^.]*repository[^.]*`false`/);
    expect(text).toMatch(/changes just those fields/);
    expect(text).toMatch(/sets a server to `false` removes it/);
    expect(text).toContain("`agents.<id>.mcpServers` is the deprecated name of `agents.<id>.settings.mcpServers`");
    expect(text).toContain("setting both on one agent is an error");
    expect(text).toContain("The same levels take `settings.mcpServers` (root, repository, stage, harness entry and agent");
  });
});
