// Real-runtime checks of a containerized script step. Each engine is checked on its own and skipped, with the reason
// printed, unless it is usable here: a rootless Podman or an identity-mapped Docker daemon, the service not running as
// root, and a small image for the host platform already present locally under the tag below. Nothing here pulls:
// to run it, load any small shell image (busybox) and tag it `conveyor-test-busybox:local` for the engine.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { hostPlatform } from "../../src/isolation/image-preparation";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import { load } from "../config/run-access-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(60_000);
const IMAGE = "conveyor-test-busybox:local";
const ENGINES = ["podman", "docker"] as const;

/** Why this engine cannot run the real checks here, or null when it can. */
function unusableReason(engine: (typeof ENGINES)[number]): string | null {
  if (process.getuid?.() === 0) return "the service runs as root";
  if (Bun.which(engine) === null) return `${engine} is not installed`;
  const probe = (args: string[]) => Bun.spawnSync([engine, ...args], { stdout: "pipe", stderr: "ignore" });
  const info = probe(["info", "--format", engine === "docker" ? "{{json .SecurityOptions}}" : "{{.Host.Security.Rootless}}"]);
  if (info.exitCode !== 0) return `${engine} is not usable by this user (info failed)`;
  const text = info.stdout.toString();
  if (engine === "docker" && /name=(rootless|userns)/.test(text)) return "docker runs rootless or with user-namespace remapping, which a step refuses";
  if (engine === "podman" && text.trim() !== "true") return "podman is not rootless here";
  const image = probe(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", IMAGE]);
  if (image.exitCode !== 0) return `no local image ${IMAGE} (tag a small shell image with it)`;
  if (image.stdout.toString().trim() !== hostPlatform()) return `the local image ${IMAGE} is not for ${hostPlatform()}`;
  return null;
}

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
  };
  const script = path.join(scripts, "job.sh");
  await writeFile(script, `cat > /dev/null\n${body}\n`);
  const result: TaskResult = await runTask(registry.require("script.run"), {
    context: { repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 1, taskInstanceId: "deploy", feedback: null } } as never,
    deps: deps as never, config: { recovery: "replay-safe", script, interpreter: ["sh"] },
    instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-1", resumed: false },
  });
  return { workspace, summary: ((result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string]).summary };
}

for (const engine of ENGINES) {
  const reason = unusableReason(engine);
  if (reason) console.warn(`SKIPPED real-runtime container tests for ${engine}: ${reason}`);
  (reason ? describe.skip : describe)(`script.run in a real ${engine} container`, () => {
    test(`AC-2.2: the working directory is /workspace and it is the bind-mounted working folder`, async () => {
      const { summary } = await runIn(engine, `printf '{"outcome":"success","summary":"%s|%s"}' "$(pwd)" "$(ls /workspace | tr '\\n' ' ')"`);
      const [cwd, listing] = summary.split("|");
      expect(cwd).toBe("/workspace");
      expect(listing).toContain("seen.txt");
    });

    test(`AC-3.1: a file written to /workspace is in the host working folder, owned by the service user`, async () => {
      const { workspace } = await runIn(engine, `echo hi > /workspace/made.txt\nprintf '{"outcome":"success","summary":"done"}'`);
      expect(await readFile(path.join(workspace, "made.txt"), "utf8")).toBe("hi\n");
      const stat = statSync(path.join(workspace, "made.txt"));
      expect([stat.uid, stat.gid]).toEqual([process.getuid!(), process.getgid!()]);
    });

    test(`AC-4.1: the process runs with the service user's ids, not root`, async () => {
      const { summary } = await runIn(engine, `printf '{"outcome":"success","summary":"%s|%s"}' "$(id -u)" "$(id -g)"`);
      const [uid, gid] = summary.split("|").map(Number);
      expect([uid, gid]).toEqual([process.getuid!(), process.getgid!()]);
      expect(uid).not.toBe(0);
    });
  });
}
