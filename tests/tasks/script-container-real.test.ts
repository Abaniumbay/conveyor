// Real-runtime checks of a containerized script step. They need a rootless Podman or a Docker daemon the service user
// can use and a small image (busybox) already present locally; where there is none they are skipped with the reason.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext, TaskContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { load } from "../config/run-access-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(60_000);
const IMAGE = "docker.io/library/busybox:latest";
const ENGINES = ["podman", "docker"] as const;

function usableEngines(): string[] {
  return ENGINES.filter((engine) => Bun.which(engine) !== null && Bun.spawnSync([engine, "image", "inspect", IMAGE], { stdout: "ignore", stderr: "ignore" }).exitCode === 0);
}
const engines = usableEngines();
const reason = process.getuid?.() === 0 ? "the service runs as root" : engines.length === 0 ? `no docker or rootless podman with the local image ${IMAGE}` : null;
if (reason) console.warn(`SKIPPED real-runtime container tests: ${reason}`);
const describeReal = reason ? describe.skip : describe;

const registry = createTaskRegistry();
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function runIn(engine: string, body: string) {
  const base = await shortTemporaryDirectory("cv-real-", { visibleInSandbox: true });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  await writeFile(path.join(workspace, "seen.txt"), "seen");
  const config = await load({
    root: { artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`, image: { reference: IMAGE }, containerRuntime: { engine } },
  });
  const deps = {
    store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: workspace }) },
    config, repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" }, issueId: "i1",
  } as unknown as TaskDeps;
  const script = path.join(scripts, "job.sh");
  await writeFile(script, `cat > /dev/null\n${body}\n`);
  const result: TaskResult = await runTask(registry.require("script.run"), {
    context: { repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 1, taskInstanceId: "deploy", feedback: null } } as unknown as Partial<TaskContext>,
    deps, config: { recovery: "replay-safe", script, interpreter: ["sh"] },
    instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-1", resumed: false },
  });
  return { workspace, summary: ((result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string]).summary };
}

describeReal("script.run in a real container", () => {
  for (const engine of engines) {
    test(`AC-2.2, AC-3.1 and AC-4.1: ${engine}: /workspace is the working directory, files keep the service user's ownership, the process is not root`, async () => {
      const { workspace, summary } = await runIn(engine, `echo hi > /workspace/made.txt\nprintf '{"outcome":"success","summary":"%s|%s|%s|%s"}' "$(pwd)" "$(ls /workspace | tr '\\n' ' ')" "$(id -u)" "$(id -g)"`);
      const [cwd, listing, uid, gid] = summary.split("|");
      expect(cwd).toBe("/workspace");
      expect(listing).toContain("seen.txt");
      expect(Number(uid)).toBe(process.getuid!());
      expect(Number(gid)).toBe(process.getgid!());
      expect(await readFile(path.join(workspace, "made.txt"), "utf8")).toBe("hi\n");
      const stat = statSync(path.join(workspace, "made.txt"));
      expect([stat.uid, stat.gid]).toEqual([process.getuid!(), process.getgid!()]);
    });
  }
});
