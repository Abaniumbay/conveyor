import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  test("AC-18.1: a Claude Code or Codex steering agent gives an ok check", () => {
    for (const type of ["claude-code", "codex"]) {
      const check = operatorCheck(config({ type, command: "claude" }))!;
      expect(check).toMatchObject({ name: "Operator", status: "ok" });
      expect(check.detail).toContain("operator");
      expect(check.detail).toContain(type);
    }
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
    raw.runners.operatorRunner = { type: runnerType };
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
