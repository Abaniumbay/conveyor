import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const REPO = path.resolve(import.meta.dir, "../..");

interface Trigger { branches?: string[]; paths?: string[] }
interface Workflow { on: { pull_request: Trigger; push: Trigger }; jobs: Record<string, { name?: string; steps: Array<{ run?: string }> }> }

async function workflow(): Promise<Workflow> {
  return parse(await readFile(path.join(REPO, ".github/workflows/screenshots.yml"), "utf8")) as Workflow;
}

/** Whether a changed file starts the workflow. */
function starts(trigger: Trigger, file: string): boolean {
  return trigger.paths!.some((pattern) => new Bun.Glob(pattern).match(file));
}

test("the Screenshots workflow runs for pull requests and main when the dashboard or its images change", async () => {
  const { on } = await workflow();
  expect(on.push.branches).toEqual(["main"]);
  for (const trigger of [on.pull_request, on.push]) {
    for (const file of [
      "src/web/styles.ts", "src/web/app/details.tsx", "src/plugins/dashboard/feed.ts", "scripts/regenerate-screenshots.ts",
      "docs/screenshots/board.png", "docs/dashboard.md", "README.md", "bun.lock", ".github/workflows/screenshots.yml",
    ]) expect({ file, starts: starts(trigger, file) }).toEqual({ file, starts: true });
    for (const file of ["src/core/engine.ts", "tests/web/render.test.ts", "docs/workers.md", "SPEC.md"])
      expect({ file, starts: starts(trigger, file) }).toEqual({ file, starts: false });
  }
});

test("the Screenshots workflow generates the images once and checks only that PNGs were created", async () => {
  const { jobs } = await workflow();
  expect(jobs.screenshots?.name).toBe("Check dashboard screenshots");
  const commands = jobs.screenshots!.steps.map((step) => step.run ?? "");
  expect(commands.filter((run) => run === "bun run docs:screenshots")).toHaveLength(1);
  const verify = commands.at(-1)!;
  expect(verify).toContain("-newer");
  expect(verify).toContain("89504e470d0a1a0a");
  // What the images show, and which ones there are, is not the workflow's concern.
  for (const content of ["sha256sum", "README.md", "docs/dashboard.md"]) expect(commands.join("\n")).not.toContain(content);
});
