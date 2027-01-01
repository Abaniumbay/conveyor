import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");
/** The removed sandbox tool's names, spelled in pieces so this file is not a hit of its own scan. */
const REMOVED = new RegExp([["bw", "rap"].join(""), ["bubble", "wrap"].join("")].join("|"), "i");
const TARGETS = ["src", "scripts", "tests", ".github", "docs", "examples", "README.md", "SPEC.md", "AGENTS.md"];

/** Files whose every mention is text about an agent CLI's own sandbox: its setup errors, which Conveyor recognises in a run's output. */
const AGENT_SANDBOX_FILES = new Set(["src/runner/sandbox-failure.ts", "tests/runner/sandbox-failure.test.ts"]);
/** A line elsewhere may quote the agent CLI's own sandbox errors, or be the upgrade note. */
const ALLOWED_LINE = new RegExp([
  String.raw`\b${["bw", "rap"].join("")}: `,
  String.raw`error building ${["bubble", "wrap"].join("")} command`,
  String.raw`\`${["bw", "rap"].join("")}\` is no longer needed`,
].join("|"), "i");

async function filesUnder(entry: string): Promise<string[]> {
  const absolute = path.join(root, entry);
  if (!existsSync(absolute)) return [];
  const names = await readdir(absolute, { withFileTypes: true }).catch(() => null);
  if (names === null) return [entry];
  return (await Promise.all(names.filter((name) => name.name !== "node_modules" && name.name !== ".git").map((name) => filesUnder(path.join(entry, name.name))))).flat();
}

describe("nothing of the removed sandbox tool is left in the repository", () => {
  test("AC-8.1: a case-insensitive scan finds only the upgrade note and text about an agent CLI's own sandbox", async () => {
    const found: string[] = [];
    const files = (await Promise.all(TARGETS.map(filesUnder))).flat().filter((file) => /\.(ts|tsx|md|yml|yaml|json|txt|sh)$/.test(file));
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      if (AGENT_SANDBOX_FILES.has(file)) continue;
      const lines = (await readFile(path.join(root, file), "utf8")).split("\n");
      lines.forEach((line, index) => { if (REMOVED.test(line) && !ALLOWED_LINE.test(line)) found.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`); });
    }
    expect(found).toEqual([]);
  });

  test("AC-8.1: the helpers and the setup action of the removed tool are gone", () => {
    const [short, long] = [["bw", "rap"].join(""), ["bubble", "wrap"].join("")];
    for (const gone of [`tests/support/${short}.ts`, `tests/support/${short}.test.ts`, `tests/support/fake-vanishing-${short}.ts`, `.github/actions/setup-${long}`, "src/isolation/sandbox.ts", "src/isolation/script-filesystem.ts", "src/isolation/script-network.ts"]) {
      expect(existsSync(path.join(root, gone)), gone).toBe(false);
    }
  });

  test("AC-7.2: the upgrade note says the tool is no longer needed and may be uninstalled", async () => {
    const operations = await readFile(path.join(root, "docs/operations.md"), "utf8");
    const note = operations.split("\n").find((line) => ALLOWED_LINE.test(line) && line.includes("no longer needed"));
    expect(note).toBeDefined();
    expect(note).toContain("you may uninstall it");
    expect(operations.slice(operations.indexOf("Upgrades and rollback"))).toContain("no longer needed");
  });
});
