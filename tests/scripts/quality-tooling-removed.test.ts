// The repository's own quality tooling is gone and nothing refers to it; the guides point to the shared tool.
// Every removed name is built from fragments so that this file does not match its own search.
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const exists = (file: string) => Bun.file(path.join(root, file)).exists();
const join = (...parts: string[]) => parts.join("");

const REMOVED_PATHS = [
  join("scripts/", "quality.ts"),
  join("scripts/", "quality/contract.ts"),
  join("scripts/", "quality/checks/complexity.ts"),
  join("scripts/check-changed", "-coverage.ts"),
  join("quality/", "limits.json"),
  join("quality/", "requirements.txt"),
  join("tests/scripts/", "quality.test.ts"),
  join("tests/scripts/", "quality-ci.test.ts"),
  join("tests/scripts/", "quality-suppressions.test.ts"),
  join("tests/scripts/", "changed-coverage.test.ts"),
  join("tests/scripts/", "quality/checks/coverage.test.ts"),
  join("tests/scripts/", "quality/checks/complexity.test.ts"),
];
const REFERENCES = [join("scripts/", "quality"), join("quality/", "limits.json"), join("quality/", "requirements.txt"), join("check-changed", "-coverage"), join("bun run ", "quality"), join("main", "-lcov")];

describe("removed quality tooling", () => {
  test("the runner, its checks and contract, and the changed-coverage script no longer exist", async () => {
    for (const file of REMOVED_PATHS.slice(0, 4)) expect(await exists(file), file).toBe(false);
  });

  test("the limits file and the requirements file are gone, the shared config is there", async () => {
    expect(await exists(REMOVED_PATHS[4]!)).toBe(false);
    expect(await exists(REMOVED_PATHS[5]!)).toBe(false);
    expect(await exists("quality/config.toml")).toBe(true);
  });

  test("package.json has no quality script and keeps the others", async () => {
    const scripts = (JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
    expect(Object.keys(scripts)).not.toContain("quality");
    for (const name of ["check", "test", "typecheck"]) expect(scripts[name], name).toBeDefined();
  });

  test("the tests of the removed tooling are gone, the architecture test stays", async () => {
    for (const file of REMOVED_PATHS.slice(6)) expect(await exists(file), file).toBe(false);
    expect(await exists("tests/scripts/architecture-boundaries.test.ts")).toBe(true);
  });

  test("no tracked file, apart from the changelog and this file, refers to the removed tooling", async () => {
    const listed = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root }).stdout.toString().split("\0").filter(Boolean);
    const self = path.relative(root, import.meta.path);
    const found: string[] = [];
    for (const file of listed) {
      if (file === "CHANGELOG.md" || file === self || !(await exists(file))) continue;
      const bytes = await Bun.file(path.join(root, file)).bytes();
      if (bytes.includes(0)) continue;
      const text = new TextDecoder().decode(bytes);
      for (const reference of REFERENCES) if (text.includes(reference)) found.push(`${file}: ${reference}`);
    }
    expect(found).toEqual([]);
  });
});

describe("the guides", () => {
  test("AGENTS.md points to the config and the shared action instead of the removed command", async () => {
    const guide = await readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(guide).not.toContain(join("bun run ", "quality"));
    expect(guide).toContain("quality/config.toml");
    expect(guide).toContain("Abaniumbay/quality-gate");
  });

  test("AGENTS.md describes the architecture scanner command the config runs", async () => {
    const guide = await readFile(path.join(root, "AGENTS.md"), "utf8");
    const config = Bun.TOML.parse(await readFile(path.join(root, "quality/config.toml"), "utf8")) as unknown as { architecture: Array<{ command: string[] }> };
    const row = guide.split("\n").find((line) => line.startsWith("|") && line.includes("scripts/architecture-boundaries.ts"))!;
    expect(row).toContain(`\`${config.architecture[0]!.command.join(" ")}\``);
    expect(row).toContain("path:line: message");
    expect(row).toContain("not in `scripts/architecture-allowlist.json`");
    expect(row).toContain("exits non-zero");
    expect(row).toContain("JSON");
    const usage = (await readFile(path.join(root, "scripts/architecture-boundaries.ts"), "utf8")).split("\n").slice(0, 10).join("\n");
    expect(usage).toContain("--check");
    expect(usage).toContain("path:line: message");
    expect(usage).toContain("JSON");
  });
});

describe("the product readers of the quality report", () => {
  test("ci-quality-report.ts and change-quality.ts are unchanged against the base branch", async () => {
    const run = (args: string[]) => Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const readers = ["src/app/ci-quality-report.ts", "src/tasks/change-quality.ts"];
    for (const file of readers) expect(await exists(file), file).toBe(true);
    const base = run(["merge-base", "origin/main", "HEAD"]);
    // Without the base branch in the clone there is nothing to compare with.
    if (base.exitCode !== 0) return;
    const diff = run(["diff", "--name-only", base.stdout.toString().trim(), "--", ...readers]);
    expect(diff.exitCode).toBe(0);
    expect(diff.stdout.toString().trim()).toBe("");
  });
});
