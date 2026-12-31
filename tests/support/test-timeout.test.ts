// The 60-second limit must reach every file of a run. A preload's setDefaultTimeout reaches only the first one in Bun 1.5.

import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");
const scripts = (JSON.parse(await readFile(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;

test("every script and workflow step that runs the tests passes the limit", async () => {
  const workflows = path.join(ROOT, ".github/workflows");
  const sources = [...Object.values(scripts), ...await Promise.all((await readdir(workflows)).map((file) => readFile(path.join(workflows, file), "utf8")))];
  const runs = sources.flatMap((source) => source.split("\n")).flatMap((line) => line.replace(/#.*/, "").match(/\bbun test\b[^&|;]*/g) ?? []).filter((command) => !command.includes(".bench.ts"));
  expect(runs.length).toBeGreaterThan(4);
  expect(runs.filter((command) => !command.includes("--timeout 60000"))).toEqual([]);
});
