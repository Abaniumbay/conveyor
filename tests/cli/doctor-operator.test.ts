import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { doctorChecks, operatorCheck, printChecks } from "../../src/cli/commands/doctor";
import type { ConveyorConfig } from "../../src/config/load";
import { load as loadAccess } from "../config/run-access-fixture";

/** A configuration with the steering agent `operator` (when `steering`) on a runner of the given type. */
function config(runner: { type: string; command?: string } | null, steering = true, agent = "operator"): ConveyorConfig {
  return {
    web: { listen: "127.0.0.1:4300", ...(steering ? { steering: { agent, workspace: "/tmp/steering" } } : {}) },
    runners: runner ? { main: { command: "tool", ...runner } } : {},
    agents: runner ? { operator: { runner: "main", tasks: [] } } : {},
  } as unknown as ConveyorConfig;
}

const made: string[] = [];
afterEach(async () => {
  await Promise.all(made.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function folder(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-operator-"));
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

/** A really loaded configuration whose steering agent works in `workspace` on a runner of `type` with `command`. */
async function loaded(workspace: string, command: string, type = "claude-code", existing?: ConveyorConfig): Promise<ConveyorConfig> {
  const base = existing ?? await loadAccess({ root: { containerRuntime: { engine: "podman" }, image: { reference: "example.com/app:1" } }, harnesses: type === "codex" ? { codex: {} } : {} });
  const runner = type === "codex" ? "codex" : "claude";
  return {
    ...base,
    web: { listen: "127.0.0.1:4300", steering: { agent: "worker", workspace } },
    agents: { ...base.agents, worker: { ...base.agents.worker!, runner } },
    runners: { ...base.runners, [runner]: { ...base.runners[runner]!, command } },
  } as unknown as ConveyorConfig;
}

describe("doctor's Operator check", () => {
  test("AC-17.1: fails for a runner whose harness cannot run the Operator, names its type, says so and gives a fix", () => {
    const check = operatorCheck(config({ type: "pi" }))!;
    expect(check.name).toBe("Operator");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("pi");
    expect(check.detail).toContain("The Operator cannot work");
    expect(check.fix).toMatch(/Codex or Claude Code/);
    const lines: string[] = [];
    printChecks({ out: (text: string) => lines.push(text) } as never, [check]);
    expect(lines.join("\n")).toMatch(/^FAIL {2}Operator: The Operator cannot work/);
    expect(lines.join("\n")).toContain("fix: point web.steering.agent");
  });

  test("AC-17.2: fails for an unknown agent and for a runner without an agent harness", () => {
    const unknown = operatorCheck(config({ type: "codex" }, true, "missing"))!;
    expect(unknown).toMatchObject({ status: "fail" });
    expect(unknown.detail).toContain("The Operator cannot work");
    expect(unknown.detail).toContain("missing");
    expect(unknown.fix).toBeTruthy();
    const script = operatorCheck(config({ type: "json-process" }))!;
    expect(script.status).toBe("fail");
    expect(script.detail).toContain("The Operator cannot work");
    expect(script.fix).toBeTruthy();
  });

  test("AC-18.1: a Claude Code or Codex steering agent with an existing folder and an installed command gives an ok check", async () => {
    const steering = await folder();
    const command = await executable(steering, "harness");
    for (const type of ["claude-code", "codex"]) {
      const check = operatorCheck(await loaded(steering, command, type))!;
      expect(check).toMatchObject({ name: "Operator", status: "ok" });
      expect(check.detail).toContain("runs the Operator");
      expect(check.detail).toContain(type);
    }
  });

  test("AC-2.1: fails when the folder holds a protected service location, and when it does not exist", async () => {
    const command = await executable(await folder(), "harness");
    const holder = path.dirname((await loaded(await folder(), command)).root);
    const holding = operatorCheck(await loaded(holder, command))!;
    expect(holding.status).toBe("fail");
    expect(holding.detail).not.toContain("runs the Operator");
    expect(holding.detail).toContain(holder);
    expect(holding.detail).toContain("would expose the protected service location");
    expect(holding.fix).toContain("web.steering.workspace");
    const lines: string[] = [];
    printChecks({ out: (text: string) => lines.push(text) } as never, [holding]);
    expect(lines.join("\n")).toMatch(/^FAIL {2}Operator:/);

    const missing = path.join(await folder(), "absent");
    const absent = operatorCheck(await loaded(missing, command))!;
    expect(absent.status).toBe("fail");
    expect(absent.detail).not.toContain("runs the Operator");
    expect(absent.detail).toContain(missing);
    expect(absent.fix).toContain("web.steering.workspace");
  });

  test("AC-2.2: fails when the harness command is not installed, not an executable file or inside a protected service location", async () => {
    const steering = await folder();
    const base = await loaded(steering, "unused");
    const inside = await executable(path.join(base.root, "bin"), "harness");
    try {
      const causes: [string, string, string][] = [
        ["no-such-harness-anywhere", "not installed", "no-such-harness-anywhere"],
        [await executable(steering, "plain", 0o644), "not an executable file", "plain"],
        [inside, "protected service location", inside],
      ];
      for (const [command, reason, named] of causes) {
        const check = operatorCheck(await loaded(steering, command, "claude-code", base))!;
        expect(check.status, command).toBe("fail");
        expect(check.detail, command).toContain(named);
        expect(check.detail, command).toContain(reason);
        expect(check.fix, command).toContain("runners.claude.command");
      }
    } finally { await rm(path.join(base.root, "bin"), { recursive: true, force: true }); }
  });

  test("AC-19.1: with no web.steering there is no Operator check, even when the agents run on pi", () => {
    expect(operatorCheck(config(null, false))).toBeNull();
    expect(operatorCheck(config({ type: "pi" }, false))).toBeNull();
  });
});

describe("conveyor doctor's report carries the Operator check", () => {
  const runtime = { execute: async () => ({ code: 0, output: "" }), findTool: () => undefined } as never;

  /** A loaded configuration whose file is then given `web.steering` and, when asked, a pi runner for the agent `operator`. */
  async function checksFor(steering: boolean, runnerType: string): Promise<{ name: string; status: string; detail: string; fix?: string }[]> {
    const loaded = await loadAccess({ agents: { operator: {} } });
    const location = (loaded as unknown as { location: string }).location;
    const file = path.join(location, "config.yml");
    const raw = JSON.parse(await readFile(file, "utf8")) as { runners: Record<string, unknown>; agents: Record<string, { runner: string }>; web?: Record<string, unknown> };
    await mkdir(path.join(location, "steering"), { recursive: true });
    raw.runners.operatorRunner = { type: runnerType, command: await executable(await folder(), "harness") };
    raw.agents.operator!.runner = "operatorRunner";
    raw.web = { ...raw.web, ...(steering ? { steering: { agent: "operator", workspace: path.join(location, "steering") } } : {}) };
    await writeFile(file, JSON.stringify(raw));
    const home = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-home-"));
    try {
      return await doctorChecks(home, location, async () => true, undefined, undefined, runtime);
    } finally { await rm(home, { recursive: true, force: true }); }
  }

  test("AC-17.1: a steering agent on pi puts a failing Operator check into the report", async () => {
    const checks = (await checksFor(true, "pi")).filter((check) => check.name === "Operator");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: "fail" });
    expect(checks[0]!.detail).toContain("pi");
    expect(checks[0]!.detail).toContain("The Operator cannot work");
    expect(checks[0]!.fix).toBeTruthy();
  });

  test("AC-18.1: a Claude Code steering agent puts an ok Operator check into the report", async () => {
    const checks = (await checksFor(true, "claude-code")).filter((check) => check.name === "Operator");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: "ok" });
  });

  test("AC-19.1: without web.steering the report has no Operator check", async () => {
    expect((await checksFor(false, "pi")).filter((check) => check.name === "Operator")).toHaveLength(0);
  });
});
