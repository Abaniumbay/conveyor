import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { operatorCheck } from "../../src/cli/commands/doctor";
import { coordinatorContainerErrors } from "../../src/config/coordinator-runs";
import type { ConveyorConfig } from "../../src/config/load";
import { assertNoStateInside, validateAgentMounts } from "../../src/isolation/agent-container";
import { coordinatorContainer } from "../../src/isolation/coordinator-container";
import { load } from "../config/run-access-fixture";

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function folder(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-start-rule-"));
  made.push(directory);
  return directory;
}

async function executable(directory: string, name: string, mode = 0o755): Promise<string> {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, name);
  await writeFile(file, "#!/bin/sh\n");
  await chmod(file, mode);
  return file;
}

describe("the Operator's start rule", () => {
  test("config check, doctor and the Operator's start decide the workspace and the command alike", async () => {
    const loaded = await load({ root: { containerRuntime: { engine: "podman" }, image: { reference: "example.com/app:1" } } });
    const clean = await folder();
    const outside = await executable(clean, "harness");
    const configured = (workspace: string, command: string): ConveyorConfig => ({
      ...loaded,
      web: { listen: "127.0.0.1:4300", steering: { agent: "worker", workspace } },
      runners: { ...loaded.runners, claude: { ...loaded.runners.claude!, command } },
    }) as unknown as ConveyorConfig;
    await mkdir(path.join(loaded.root, "steering"), { recursive: true });
    const container = (config: ConveyorConfig) => coordinatorContainer(config, {}, { label: "The Operator" });
    const refusal = (step: () => void): string | null => {
      try { step(); return null; } catch (error) { return (error as Error).message; }
    };
    const start = async (config: ConveyorConfig) => ({ home: path.join(await folder(), "home"), scratch: path.join(await folder(), "scratch") });

    // The working folder: holds service state (refused), lies inside it, is clean or does not exist (accepted).
    const workspaces: [string, string, boolean][] = [
      ["contains the root", path.dirname(loaded.root), true],
      ["inside the root", path.join(loaded.root, "steering"), false],
      ["clean", clean, false],
      ["missing", path.join(clean, "missing"), false],
    ];
    for (const [name, workspace, refused] of workspaces) {
      const config = configured(workspace, outside);
      const { home, scratch } = await start(config);
      const run = refusal(() => assertNoStateInside(container(config), { workspace, home, scratch }));
      const check = coordinatorContainerErrors(config).filter((error) => error.includes("web.steering.workspace"));
      expect(run !== null, name).toBe(refused);
      expect(check.length, name).toBe(refused ? 1 : 0);
      if (run !== null) {
        expect(check[0], name).toContain(run);
        expect(check[0], name).toContain(loaded.root);
      }
      // doctor refuses the same folders, and a missing one on top (it inspects the filesystem).
      const doctor = operatorCheck(config)!;
      expect(doctor.status === "fail", name).toBe(refused || name === "missing");
      if (run !== null) expect(doctor.detail, name).toContain(run);
    }

    // The harness command: missing, not an executable file, inside the root, installed outside.
    const commands: [string, string, boolean][] = [
      ["missing", "no-such-harness-anywhere", true],
      ["not executable", await executable(clean, "plain", 0o644), true],
      ["inside the root", await executable(path.join(loaded.root, "bin"), "harness"), true],
      ["installed", outside, false],
    ];
    for (const [name, command, refused] of commands) {
      const config = configured(clean, command);
      const { home, scratch } = await start(config);
      const filesystem = { workspace: clean, home, scratch, artifacts: path.join(loaded.root, "state/artifacts"), command, env: {}, unprepared: true };
      const run = refusal(() => validateAgentMounts(container(config), filesystem));
      const doctor = operatorCheck(config)!;
      expect(run !== null, name).toBe(refused);
      expect(doctor.status === "fail", name).toBe(refused);
      if (run !== null) {
        expect(doctor.detail, name).toContain(run.replace(/^.*?the harness command/, "the harness command"));
        expect(doctor.fix, name).toContain("runners.claude.command");
      } else expect(doctor.detail).toContain("runs the Operator");
    }
    await rm(path.join(loaded.root, "bin"), { recursive: true, force: true });
  });
});
