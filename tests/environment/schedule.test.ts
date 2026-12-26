import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { CHECK_TIME_LIMIT_MS, checkDue, RECHECK_HEALTHY_MS, RETRY_PROBLEM_MS } from "../../src/environment/schedule";

const T = Date.parse("2026-12-01T00:00:00Z");
const at = (offset: number) => T + offset;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const healthy = (completedAt: number) => ({ completedAt: new Date(completedAt).toISOString(), result: "healthy" as const, problem: false });

describe("when an environment is checked", () => {
  test("AC-5.1: a healthy environment is due 24 hours after its last completed check, not a minute before", () => {
    expect(checkDue(healthy(T), at(24 * HOUR - MINUTE))).toBe(false);
    expect(checkDue(healthy(T), at(24 * HOUR))).toBe(true);
  });

  test("AC-5.2: the window runs from the completed time, not from the start", () => {
    // Started at T, completed at T+10m.
    const done = healthy(at(10 * MINUTE));
    expect(checkDue(done, at(24 * HOUR + 9 * MINUTE))).toBe(false);
    expect(checkDue(done, at(24 * HOUR + 10 * MINUTE))).toBe(true);
  });

  test("AC-6.1: with a problem open the check is due at the retry interval and not before", () => {
    const open = { completedAt: new Date(T).toISOString(), result: "failed" as const, problem: true };
    expect(checkDue(open, at(RETRY_PROBLEM_MS - 1))).toBe(false);
    expect(checkDue(open, at(RETRY_PROBLEM_MS))).toBe(true);
  });

  test("an environment never checked is due, and an inconclusive one is tried again at the retry interval", () => {
    expect(checkDue({ completedAt: null, result: null, problem: false }, T)).toBe(true);
    const unsure = { completedAt: new Date(T).toISOString(), result: "inconclusive" as const, problem: false };
    expect(checkDue(unsure, at(RETRY_PROBLEM_MS - 1))).toBe(false);
    expect(checkDue(unsure, at(RETRY_PROBLEM_MS))).toBe(true);
  });
});

describe("docs/operations.md environment checks", () => {
  const read = async () => readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");

  test("AC-6.2/AC-31.2: the retry interval, the recheck window and the time limit are documented and equal the ones in effect", async () => {
    const text = await read();
    const section = text.slice(text.indexOf("## Environment checks"));
    expect(section).toContain(`every ${RETRY_PROBLEM_MS / MINUTE} minutes while a problem is open`);
    expect(section).toContain(`${RECHECK_HEALTHY_MS / HOUR} hours after its last completed check`);
    expect(section).toContain(`${CHECK_TIME_LIMIT_MS / MINUTE} minutes`);
    expect(section).toContain("inconclusive");
  });
});

describe("docs/operations.md example", () => {
  test("AC-53.1: the example parses as a valid configuration and declares commands with versions, hosts, services and memory", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");
    const block = /## Environment checks[\s\S]*?```yaml\n([\s\S]*?)```/.exec(text)![1]!;
    const { repositories } = Bun.YAML.parse(block) as { repositories: { app: Record<string, unknown> } };
    const { load } = await import("../config/run-access-fixture");
    const config = await load({ repositories: { app: { extra: repositories.app } } });
    const requires = config.repositories.app!.requires!;
    expect(Object.keys(requires.commands)).toEqual(["dart", "npm"]);
    expect(requires.commands.dart).toBe(">=3.4");
    expect(requires.hosts).toEqual(["registry.example.com"]);
    expect(requires.services).toEqual(["postgres"]);
    expect(requires.memory).toBe(8 * 1024 ** 3);
  });
});
