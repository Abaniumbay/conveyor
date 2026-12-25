// The 60-second limit must reach every file of a run. A preload's setDefaultTimeout reaches only the first one in Bun 1.5.

import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");
const scripts = (JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

test("the limit of the test script reaches a file after the first", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "test-timeout-"));
  try {
    // The second file alone takes longer than Bun's 5-second default.
    for (const [name, ms] of [["a", 0], ["b", 5_400]] as const) {
      await writeFile(path.join(folder, `${name}.test.ts`), `import { test } from "bun:test";\ntest("${name}", async () => { await Bun.sleep(${ms}); });\n`);
    }
    const flags = scripts.test!.split(" ").slice(2);
    const run = Bun.spawn([process.execPath, "test", ...flags, "./a.test.ts", "./b.test.ts"], { cwd: folder, stdout: "pipe", stderr: "pipe" });
    const [output, code] = await Promise.all([new Response(run.stderr).text(), run.exited]);
    expect(output).toContain("2 pass");
    expect(code).toBe(0);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, 60_000);

test("every script and workflow step that runs the tests passes the limit", async () => {
  const workflows = path.join(ROOT, ".github/workflows");
  const sources = [...Object.values(scripts), ...await Promise.all((await readdir(workflows)).map((file) => readFile(path.join(workflows, file), "utf8")))];
  const runs = sources.flatMap((source) => source.split("\n")).flatMap((line) => line.replace(/#.*/, "").match(/\bbun test\b[^&|;]*/g) ?? []).filter((command) => !command.includes(".bench.ts"));
  expect(runs.length).toBeGreaterThan(4);
  expect(runs.filter((command) => !command.includes("--timeout 60000"))).toEqual([]);
});
