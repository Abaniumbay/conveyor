import { describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { RULES, findViolations, formatViolation, importSpecifiers, violationKey, violationsOf } from "../../scripts/architecture-boundaries";

const ROOT = path.join(import.meta.dir, "../..");
const ALLOWLIST = path.join(ROOT, "scripts/architecture-allowlist.json");

const FILES = new Set([
  "src/core/scheduler.ts",
  "src/plugins/github/shared/adapter.ts",
  "src/plugins/github/shared/events.ts",
  "src/plugins/codex/harness.ts",
  "src/plugins/index.ts",
  "src/harness/types.ts",
  "src/plugins/claude-code/claude-code.ts",
  "src/cli/commands/serve.ts",
  "src/db/store.ts",
  "src/plugins/github/items/index.ts",
  "src/plugins/github/shared/transport.ts",
  "src/plugins/jira/items/index.ts",
]);

const keys = (file: string, source: string) => violationsOf(file, source, FILES).map(violationKey);

describe("architecture boundaries", () => {
  test("src/ crosses no boundary beyond scripts/architecture-allowlist.json", async () => {
    const allowed = new Set<string>(JSON.parse(await readFile(ALLOWLIST, "utf8")));
    const actual = (await findViolations(ROOT)).map(violationKey);
    const added = actual.filter((key) => !allowed.has(key));
    const gone = [...allowed].filter((key) => !actual.includes(key));
    const problems = [
      ...added.map((key) => `new boundary violation: ${key}\n  ${RULES[key.split(" ")[0] as keyof typeof RULES]}`),
      ...gone.map((key) => `fixed, so delete it from scripts/architecture-allowlist.json: ${key}`),
    ];
    if (problems.length > 0) throw new Error(problems.join("\n"));
  });

  test("a core module importing a provider implementation is a violation", () => {
    expect(keys("src/core/scheduler.ts", 'import { GitHubAdapter } from "../plugins/github/shared/adapter";'))
      .toEqual(["implementation-import src/core/scheduler.ts -> src/plugins/github/shared/adapter.ts"]);
  });

  test("a type-only import of an implementation is a violation", () => {
    expect(keys("src/core/scheduler.ts", 'import type { GitHubAdapter } from "../plugins/github/shared/adapter";'))
      .toEqual(["implementation-import src/core/scheduler.ts -> src/plugins/github/shared/adapter.ts"]);
  });

  test("importing a harness implementation outside the composition root is a violation", () => {
    expect(keys("src/core/scheduler.ts", 'import { codexHarness } from "../plugins/codex/harness";'))
      .toEqual(["implementation-import src/core/scheduler.ts -> src/plugins/codex/harness.ts"]);
  });

  test("importing a port is not a violation", () => {
    expect(keys("src/core/scheduler.ts", 'import type { Harness } from "../harness/types";')).toEqual([]);
  });

  test("a task, a runner or a harness plugin that starts a process is a violation", () => {
    const source = 'const child = Bun.spawn(["claude"]);';
    for (const file of ["src/tasks/script.ts", "src/runner/json-process.ts", "src/plugins/claude-code/claude-code.ts"]) {
      expect(keys(file, source)).toEqual([`process-start ${file} -> Bun.spawn`]);
    }
    expect(keys("src/plugins/codex/harness.ts", 'import { spawn } from "node:child_process";')).toEqual(["process-start src/plugins/codex/harness.ts -> node:child_process"]);
  });

  test("the execution backend and a code host's own commands may start processes", () => {
    const source = 'const child = Bun.spawn(["git"]);';
    expect(keys("src/execution/local.ts", source)).toEqual([]);
    expect(keys("src/plugins/github/shared/adapter.ts", source)).toEqual([]);
  });

  test("the composition root may import implementations", () => {
    expect(keys("src/cli/commands/serve.ts", 'import { GitHubAdapter } from "../../plugins/github/shared/adapter";')).toEqual([]);
  });

  test("an implementation may import its own provider's modules", () => {
    expect(keys("src/plugins/github/shared/adapter.ts", 'import { normalizeGitHubEvent } from "./events";')).toEqual([]);
  });

  test("the plugin list may import every plugin", () => {
    expect(keys("src/plugins/index.ts", 'import { codexHarness } from "./codex/harness";\nimport { GitHubAdapter } from "./github/shared/adapter";')).toEqual([]);
  });

  test("a plugin importing another plugin is a violation", () => {
    expect(keys("src/plugins/jira/items/index.ts", 'import { transport } from "../../github/shared/transport";'))
      .toEqual(["plugin-import src/plugins/jira/items/index.ts -> src/plugins/github/shared/transport.ts"]);
  });

  test("a plugin may import its own provider's shared code", () => {
    expect(keys("src/plugins/github/items/index.ts", 'import { transport } from "../shared/transport";')).toEqual([]);
  });

  test("bun:sqlite outside src/db is a violation", () => {
    expect(keys("src/core/scheduler.ts", 'import { Database } from "bun:sqlite";'))
      .toEqual(["sqlite-access src/core/scheduler.ts -> bun:sqlite"]);
  });

  test("calling .sqlite() outside src/db is a violation", () => {
    expect(keys("src/core/scheduler.ts", "const rows = store.sqlite().query('select 1').all();"))
      .toEqual(["sqlite-access src/core/scheduler.ts -> .sqlite()"]);
  });

  test("src/db may use SQLite directly", () => {
    expect(keys("src/db/store.ts", 'import { Database } from "bun:sqlite";\nthis.sqlite();')).toEqual([]);
  });

  test("an import mentioned only in a comment is not a violation", () => {
    expect(keys("src/core/scheduler.ts", '// import { GitHubAdapter } from "../plugins/github/shared/adapter";\n/* import "../plugins/codex/harness"; */')).toEqual([]);
  });

  test("re-exports, side-effect and dynamic imports are scanned", () => {
    expect(importSpecifiers('export { a } from "./a";\nimport "./b";\nconst c = await import("./c");')).toEqual(["./a", "./b", "./c"]);
  });
});

describe("the quality gate's `lines` mode", () => {
  const lines = (file: string, source: string) => violationsOf(file, source, FILES).map(formatViolation);

  test("reports the line of the offending statement or call for each rule kind, comments included", () => {
    expect(lines("src/core/scheduler.ts", '/* one\n two\n three */\nimport { x } from "../plugins/codex/harness";')[0]).toStartWith("src/core/scheduler.ts:4: ");
    expect(lines("src/core/scheduler.ts", 'import {\n a,\n} from "../plugins/codex/harness";')[0]).toStartWith("src/core/scheduler.ts:1: ");
    expect(lines("src/core/scheduler.ts", '// a\n// b\nimport { Database } from "bun:sqlite";')[0]).toStartWith("src/core/scheduler.ts:3: ");
    expect(lines("src/core/scheduler.ts", "a;\nb;\nc;\nd;\nstore.sqlite();")[0]).toStartWith("src/core/scheduler.ts:5: ");
    expect(lines("src/tasks/script.ts", 'const a = 1;\nBun.spawn(["x"]);')[0]).toStartWith("src/tasks/script.ts:2: ");
  });

  test("keeps the violation key, so allowlist entries stay valid", () => {
    const [violation] = violationsOf("src/core/scheduler.ts", '\n\nimport { x } from "../plugins/codex/harness";', FILES);
    expect(violationKey(violation!)).toBe("implementation-import src/core/scheduler.ts -> src/plugins/codex/harness.ts");
  });

  test("a violation repeated in one file is reported once, at its first occurrence", () => {
    const source = 'import { a } from "../plugins/codex/harness";\n\n\n\n\nconst b = await import("../plugins/codex/harness");';
    const found = lines("src/core/scheduler.ts", source);
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith("src/core/scheduler.ts:1: ");
  });

  /** A repository tree in a temp folder: the scanner and its allowlist under scripts/, and the given source files. */
  async function tree(allowlist: string[], sources: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "architecture-"));
    await mkdir(path.join(dir, "scripts"), { recursive: true });
    await copyFile(path.join(ROOT, "scripts/architecture-boundaries.ts"), path.join(dir, "scripts/architecture-boundaries.ts"));
    await writeFile(path.join(dir, "scripts/architecture-allowlist.json"), JSON.stringify(allowlist));
    for (const [file, source] of Object.entries(sources)) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), source);
    }
    return dir;
  }

  /** Runs the command the quality config names, in `cwd`. */
  async function configured(cwd: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const config = Bun.TOML.parse(await readFile(path.join(ROOT, "quality/config.toml"), "utf8")) as unknown as { architecture: Array<{ command: string[] }> };
    const child = Bun.spawn([process.execPath, ...config.architecture[0]!.command.slice(1)], { cwd, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exitCode };
  }

  const SCHEDULER = 'import { codexHarness } from "../plugins/codex/harness";\n';
  const VIOLATING = { "src/core/scheduler.ts": `// header\n${SCHEDULER}`, "src/plugins/codex/harness.ts": "export const codexHarness = 1;\n" };
  const SCHEDULER_KEY = "implementation-import src/core/scheduler.ts -> src/plugins/codex/harness.ts";

  test("prints one `path:line: message` line and exits non-zero for a violation outside the allowlist", async () => {
    const dir = await tree([], VIOLATING);
    try {
      const { stdout, stderr, exitCode } = await configured(dir);
      expect(stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(stdout.trimEnd()).toMatch(/^src\/core\/scheduler\.ts:2: .+$/);
      expect(stdout).toContain("src/plugins/codex/harness.ts");
      expect(stdout).toContain("implementation-import");
      expect(stderr).not.toContain("scheduler.ts");
      expect(exitCode).not.toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prints nothing and exits zero when every violation is allowlisted", async () => {
    const dir = await tree([SCHEDULER_KEY], VIOLATING);
    try {
      expect(await configured(dir)).toEqual({ stdout: "", stderr: "", exitCode: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("prints only the violation that is not allowlisted, and the repository itself is clean", async () => {
    const dir = await tree([SCHEDULER_KEY], { ...VIOLATING, "src/core/other.ts": `\n\n${SCHEDULER}` });
    try {
      const { stdout, exitCode } = await configured(dir);
      expect(stdout.trimEnd().split("\n")).toHaveLength(1);
      expect(stdout).toStartWith("src/core/other.ts:3: ");
      expect(exitCode).not.toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(await configured(ROOT)).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });

  test("without the flag it still prints every violation as JSON, the allowlist ignored", async () => {
    const dir = await tree([SCHEDULER_KEY], VIOLATING);
    try {
      const child = Bun.spawn([process.execPath, "scripts/architecture-boundaries.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      const output = JSON.parse(await new Response(child.stdout).text()) as Array<{ rule: string; file: string; target: string }>;
      expect(await child.exited).toBe(0);
      expect(output.map((violation) => `${violation.rule} ${violation.file} -> ${violation.target}`)).toEqual([SCHEDULER_KEY]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the scanner, its allowlist and this test stay in the repository", async () => {
    for (const file of ["scripts/architecture-boundaries.ts", "scripts/architecture-allowlist.json", "tests/scripts/architecture-boundaries.test.ts"]) {
      expect(await Bun.file(path.join(ROOT, file)).exists(), file).toBe(true);
    }
  });
});
