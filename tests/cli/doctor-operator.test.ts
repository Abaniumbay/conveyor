import { describe, expect, test } from "bun:test";

import { operatorCheck, printChecks } from "../../src/cli/commands/doctor";
import type { ConveyorConfig } from "../../src/config/load";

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
