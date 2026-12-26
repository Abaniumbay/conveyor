import { describe, expect, test } from "bun:test";

import { parseRange, parseVersion } from "../../src/config/requirements";
import { load, rejection } from "./run-access-fixture";

const withRequires = (requires: unknown, services?: unknown) => ({ repositories: { repo: { extra: { requires, ...(services ? { services } : {}) } } } });
const POSTGRES = { image: { reference: "docker.io/library/postgres:18" }, ports: [5432], readiness: { command: ["pg_isready"], timeout: "60s" } };

describe("repository requirements", () => {
  test("AC-17.3: an invalid version range is rejected naming the repository, the command and the range", async () => {
    const message = await rejection(withRequires({ commands: { dart: "~~3" } }));
    expect(message).toContain("repo");
    expect(message).toContain("requires.commands.dart");
    expect(message).toContain("version comparators");
  });

  test("AC-20.3: a required service the repository does not declare is a configuration error naming it", async () => {
    const message = await rejection(withRequires({ services: ["unknown"] }));
    expect(message).toContain("unknown");
    expect(message).toContain("does not declare");
  });

  test("AC-20.3 control: a declared required service loads", async () => {
    const config = await load(withRequires({ services: ["postgres"] }, { postgres: POSTGRES }));
    expect(config.repositories.repo!.requires!.services).toEqual(["postgres"]);
  });

  test("AC-53.1: a complete declaration loads with commands, hosts, services and memory", async () => {
    const config = await load(withRequires({ commands: { dart: ">=3.4", npm: "any" }, hosts: ["registry.example.com"], services: ["postgres"], memory: "8GiB" }, { postgres: POSTGRES }));
    expect(config.repositories.repo!.requires).toEqual({ commands: { dart: ">=3.4", npm: "any" }, hosts: ["registry.example.com"], services: ["postgres"], memory: 8 * 1024 ** 3 });
  });

  test("a repository without requires has none", async () => {
    expect((await load({})).repositories.repo!.requires).toBeUndefined();
  });
});

describe("version ranges", () => {
  const holds = (range: string, version: string) => parseRange(range)!(parseVersion(version)!);

  test("AC-18.1: boundaries of satisfied ranges pass and the strict one fails", () => {
    for (const range of [">=1.2.3", ">=1.0.0 <2.0.0", "^1.2", "any"]) expect(holds(range, "1.2.3")).toBe(true);
    expect(holds(">1.2.3", "1.2.3")).toBe(false);
    expect(holds(">=2.0.0", "versioned 1.2.3")).toBe(false);
  });

  test("tilde, caret on zero versions and partial equality", () => {
    expect(holds("~1.2.3", "1.2.9")).toBe(true);
    expect(holds("~1.2.3", "1.3.0")).toBe(false);
    expect(holds("^0.2.3", "0.2.9")).toBe(true);
    expect(holds("^0.2.3", "0.3.0")).toBe(false);
    expect(holds("=1.2", "1.2.7")).toBe(true);
  });

  test("a text without a version has none, and bad ranges do not parse", () => {
    expect(parseVersion("no digits here")).toBeNull();
    expect(parseRange("~~3")).toBeNull();
    expect(parseRange("")).toBeNull();
  });
});
