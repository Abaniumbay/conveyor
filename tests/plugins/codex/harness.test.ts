import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { tmpdir } from "node:os";
import path from "node:path";

import { codexHarness } from "../../../src/plugins/codex/harness";
import { bwrapUnavailableReason } from "../../support/bwrap";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED Codex harness tests: \`bwrap\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;

describeSandbox("codexHarness", () => {
  test("advertises session resume and drives `codex exec resume` with a persisted session", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-harness-"));
    directories.push(directory);
    const executable = path.join(directory, "fake-codex");
    const artifactsDirectory = path.join(directory, "a");
    const capture = path.join(artifactsDirectory, "capture.json");
    await mkdir(path.join(directory, "workspace"));
    await mkdir(artifactsDirectory);
    await writeFile(executable, `#!/usr/bin/env bun
      const args = process.argv.slice(2);
      await Bun.write(process.env.CAPTURE!, JSON.stringify(args));
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t-1" }));
    `);
    await chmod(executable, 0o755);

    expect(codexHarness.id).toBe("codex");
    expect(codexHarness.capabilities).toEqual({ sessionResume: true });
    const input = {
      command: executable, workspace: path.join(directory, "workspace"), artifactsDirectory,
      prompt: "go", sandbox: "read-only" as const, automaticApprovals: false,
      mcp: { command: "bun", args: [] }, env: { ...defaultRunVariables(), CAPTURE: capture },
    };

    await codexHarness.run(input);
    const fresh = JSON.parse(await readFile(capture, "utf8")) as string[];
    expect(fresh[1]).not.toBe("resume");
    expect(fresh).not.toContain("--ephemeral");

    const result = await codexHarness.run({
      ...input, resumeSessionId: "sess-1", answeredQuestion: { question: "Which?", answer: "A" },
    });
    expect(result.sessionId).toBe("t-1");
    const resumed = JSON.parse(await readFile(capture, "utf8")) as string[];
    expect(resumed.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(resumed).toContain("sess-1");
  });

  test("a persisted run outside a Git checkout skips the trusted-directory check", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-harness-trust-"));
    directories.push(directory);
    const executable = path.join(directory, "fake-codex");
    const artifactsDirectory = path.join(directory, "a");
    const capture = path.join(artifactsDirectory, "capture.json");
    await mkdir(path.join(directory, "workspace"));
    await mkdir(artifactsDirectory);
    await writeFile(executable, `#!/usr/bin/env bun
      const args = process.argv.slice(2);
      await Bun.write(process.env.CAPTURE!, JSON.stringify(args));
      if (!args.includes("--skip-git-repo-check")) {
        console.error("Not inside a trusted directory and --skip-git-repo-check was not specified.");
        process.exit(1);
      }
      await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: []
      }));
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t-3" }));
    `);
    await chmod(executable, 0o755);

    const result = await codexHarness.run({
      command: executable, workspace: path.join(directory, "workspace"), artifactsDirectory,
      prompt: "go", sandbox: "read-only", automaticApprovals: false,
      mcp: { command: "bun", args: [] }, env: { ...defaultRunVariables(), CAPTURE: capture },
    });
    expect(result.stageResult.outcome).toBe("success");
    const args = JSON.parse(await readFile(capture, "utf8")) as string[];
    expect(args).toContain("--skip-git-repo-check");
    expect(args).not.toContain("--ephemeral");
    expect(args[1]).not.toBe("resume");
  });

  test("runs legacy producers ephemeral, legacy checks against the check schema and the Operator without one", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-harness-legacy-"));
    directories.push(directory);
    const executable = path.join(directory, "fake-codex");
    const artifactsDirectory = path.join(directory, "a");
    const capture = path.join(artifactsDirectory, "capture.json");
    await mkdir(path.join(directory, "workspace"));
    await mkdir(artifactsDirectory);
    await writeFile(executable, `#!/usr/bin/env bun
      const args = process.argv.slice(2);
      await Bun.write(process.env.CAPTURE!, JSON.stringify(args));
      const schema = args.includes("--output-schema") ? await Bun.file(args[args.indexOf("--output-schema") + 1]).json() : null;
      if (schema?.properties?.decision) {
        await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({ version: 1, decision: "pass", status: "ready", reason: null, evidence: [], requiredFixes: [], criteria: [] }));
      } else if (schema) {
        await Bun.write(args[args.indexOf("-o") + 1], JSON.stringify({ version: 1, outcome: "success", status: "done", summary: "ok", reason: null, metrics: {}, artifacts: [] }));
      }
      console.log(JSON.stringify({ type: "thread.started", thread_id: "t-2" }));
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Board checked." } }));
    `);
    await chmod(executable, 0o755);
    const input = {
      command: executable, workspace: path.join(directory, "workspace"), artifactsDirectory,
      prompt: "go", sandbox: "read-only" as const, automaticApprovals: false,
      mcp: { command: "bun", args: [] }, env: { ...defaultRunVariables(), CAPTURE: capture },
    };
    const captured = async () => JSON.parse(await readFile(capture, "utf8")) as string[];

    expect((await codexHarness.runEphemeral!(input)).stageResult.summary).toBe("ok");
    expect(await captured()).toContain("--ephemeral");
    expect(await codexHarness.check!(input)).toMatchObject({ decision: "pass", status: "ready" });
    expect(await captured()).toContain("--output-schema");
    expect(await codexHarness.steer!(input)).toMatchObject({ summary: "Board checked.", sessionId: "t-2" });
    expect(await captured()).not.toContain("--output-schema");
  });
});
