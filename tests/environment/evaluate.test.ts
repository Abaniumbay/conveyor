import { describe, expect, test } from "bun:test";

import { requirementsSchema } from "../../src/config/requirements";
import { evaluateBuiltIns, evaluateRequirements, redact, resultOf } from "../../src/environment/evaluate";

const requires = (input: unknown) => requirementsSchema.parse(input);
const none = { commands: {}, hosts: {}, services: {} };
const present = (version: string) => ({ found: true as const, version });

describe("requirement evaluation", () => {
  test("AC-15: a missing command is named and the present one is not a problem", () => {
    const outcomes = evaluateRequirements(requires({ commands: { "no-such-tool-xyz": "any", sh: "any" } }), { ...none, commands: { sh: present("") } });
    expect(outcomes.filter((outcome) => outcome.status === "failed").map((outcome) => outcome.id)).toEqual(["command:no-such-tool-xyz"]);
    expect(outcomes.find((outcome) => outcome.status === "failed")!.detail).toContain("no-such-tool-xyz");
  });

  test("AC-15.2: several missing commands are each named", () => {
    const outcomes = evaluateRequirements(requires({ commands: { dart: "any", flutter: "any", npm: "any" } }), { ...none, commands: { dart: { found: false }, flutter: { found: false }, npm: { found: false } } });
    expect(outcomes.map((outcome) => outcome.id)).toEqual(["command:dart", "command:flutter", "command:npm"]);
    expect(outcomes.every((outcome) => outcome.status === "failed")).toBe(true);
  });

  test("AC-17: a version outside the range shows observed against required", () => {
    const [outcome] = evaluateRequirements(requires({ commands: { versioned: ">=2.0.0" } }), { ...none, commands: { versioned: present("versioned 1.2.3") } });
    expect(outcome!.status).toBe("failed");
    expect(outcome!.detail).toContain("1.2.3");
    expect(outcome!.detail).toContain(">=2.0.0");
  });

  test("AC-17.2: a version that cannot be read is a failure, not a pass", () => {
    const [outcome] = evaluateRequirements(requires({ commands: { quiet: ">=1.0.0" } }), { ...none, commands: { quiet: present("hello") } });
    expect(outcome!.status).toBe("failed");
    expect(outcome!.detail).toContain("could not be read");
  });

  test("AC-18: satisfied ranges pass, the strict control fails, and a satisfied command does not hide an absent one", () => {
    const seen = { ...none, commands: { versioned: present("versioned 1.2.3"), gone: { found: false as const } } };
    for (const range of [">=1.2.3", ">=1.0.0 <2.0.0", "^1.2", "any"]) {
      expect(evaluateRequirements(requires({ commands: { versioned: range } }), seen)[0]!.status).toBe("passed");
    }
    const strict = evaluateRequirements(requires({ commands: { versioned: ">1.2.3" } }), seen)[0]!;
    expect(strict.status).toBe("failed");
    expect(strict.detail).toContain("1.2.3");
    expect(strict.detail).toContain(">1.2.3");
    const mixed = evaluateRequirements(requires({ commands: { versioned: ">=1.0.0", gone: "any" } }), seen);
    expect(mixed.map((outcome) => [outcome.id, outcome.status])).toEqual([["command:versioned", "passed"], ["command:gone", "failed"]]);
  });

  test("AC-19: unreachable hosts are named and a reachable one is not", () => {
    const outcomes = evaluateRequirements(requires({ hosts: ["a.example.com", "b.example.com", "c.example.com"] }), { ...none, hosts: { "a.example.com": false, "b.example.com": true } });
    expect(outcomes.filter((outcome) => outcome.status === "failed").map((outcome) => outcome.id)).toEqual(["host:a.example.com", "host:c.example.com"]);
  });

  test("AC-20: a service that is not ready is named", () => {
    const outcomes = evaluateRequirements(requires({ services: ["postgres"] }), { ...none, services: { postgres: false } });
    expect(outcomes[0]).toMatchObject({ id: "service:postgres", status: "failed" });
    expect(evaluateRequirements(requires({ services: ["postgres"] }), { ...none, services: { postgres: true } })[0]!.status).toBe("passed");
  });

  test("AC-21: memory below the minimum reports both; running jobs do not count, a machine limit does", () => {
    const GiB = 1024 ** 3;
    const [low] = evaluateRequirements(requires({ memory: "16GiB" }), { ...none, memory: { total: 8 * GiB } });
    expect(low!.status).toBe("failed");
    expect(low!.detail).toContain("16 GiB");
    expect(low!.detail).toContain("8 GiB");
    expect(evaluateRequirements(requires({ memory: "8GiB" }), { ...none, memory: { total: 16 * GiB } })[0]!.status).toBe("passed");
    expect(evaluateRequirements(requires({ memory: "8GiB" }), { ...none, memory: { total: 16 * GiB, limit: 4 * GiB } })[0]!.status).toBe("failed");
  });
});

describe("built-in prerequisites", () => {
  const ok = { image: { ok: true as const }, sandbox: { ok: true as const }, git: true };

  test("AC-27: an agent environment checks image, sandbox, git, harness and login; a script one no harness", () => {
    const agent = evaluateBuiltIns("agent", { ...ok, harness: { name: "codex", startable: true, login: "valid" } });
    expect(agent.map((outcome) => outcome.id)).toEqual(["agent:image", "agent:sandbox", "agent:git", "harness:codex", "login:codex"]);
    expect(evaluateBuiltIns("script", ok).map((outcome) => outcome.id)).toEqual(["script:image", "script:sandbox", "script:git"]);
    expect(resultOf(agent)).toBe("healthy");
  });

  test("AC-22/23: an unstartable harness is unavailable; an expired login is an expiry; an unanswered probe claims neither", () => {
    expect(evaluateBuiltIns("agent", { ...ok, harness: { name: "claude-code", startable: false, login: "unknown" } }).find((outcome) => outcome.status === "failed")).toMatchObject({ id: "harness:claude-code" });
    const expired = evaluateBuiltIns("agent", { ...ok, harness: { name: "codex", startable: true, login: "expired" } }).find((outcome) => outcome.status === "failed")!;
    expect(expired.id).toBe("login:codex");
    expect(expired.detail).toContain("expired");
    expect(evaluateBuiltIns("agent", { ...ok, harness: { name: "codex", startable: true, login: "unknown" } }).map((outcome) => outcome.id)).toEqual(["agent:image", "agent:sandbox", "agent:git", "harness:codex"]);
  });

  test("AC-24/25/26: sandbox startup failure, missing git and an unavailable image are named", () => {
    const outcomes = evaluateBuiltIns("script", { image: { ok: false, reference: "example.com/app:1", message: "manifest unknown" }, sandbox: { ok: false, message: "cannot create user namespace" }, git: false });
    expect(outcomes.find((outcome) => outcome.id === "script:image")!.detail).toContain("example.com/app:1");
    expect(outcomes.find((outcome) => outcome.id === "script:image")!.detail).toContain("manifest unknown");
    expect(outcomes.find((outcome) => outcome.id === "script:sandbox")!.detail).toContain("cannot create user namespace");
    expect(outcomes.find((outcome) => outcome.id === "script:git")!.detail).toContain("git is unavailable");
  });
});

describe("redaction", () => {
  test("AC-52: a secret value is removed from any text", () => {
    expect(redact("token=s3cr3t-value and again s3cr3t-value", ["s3cr3t-value"])).toBe("token=[redacted] and again [redacted]");
  });
});
