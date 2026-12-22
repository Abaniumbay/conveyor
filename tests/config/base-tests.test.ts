import { describe, expect, test } from "bun:test";

import { load, rejection } from "./run-access-fixture";

const settings = (baseTests: Record<string, unknown>) => ({ repositories: { repo: { settings: { baseTests } } } });
const VALID = { command: "scripts/base-tests.ts", report: "reports/junit.xml", testFiles: ["tests/**/*.test.ts"] };

describe("repositories.<id>.settings.baseTests", () => {
  test("AC-1.7: a block with a command, a report path and test-file patterns loads; the patterns are optional", async () => {
    const full = await load(settings(VALID));
    expect(full.repositories.repo!.settings.baseTests).toEqual(VALID);
    const { testFiles: _omitted, ...withoutPatterns } = VALID;
    const bare = await load(settings(withoutPatterns));
    expect(bare.repositories.repo!.settings.baseTests).toEqual(withoutPatterns);
  });

  test("AC-1.7: an empty or missing command is rejected with the key path of the command", async () => {
    expect(await rejection(settings({ ...VALID, command: "" }))).toContain("repositories.repo.settings.baseTests.command");
    const { command: _omitted, ...missing } = VALID;
    expect(await rejection(settings(missing))).toContain("repositories.repo.settings.baseTests.command");
  });

  test("AC-1.7: an unknown key is rejected with the key path of the block", async () => {
    expect(await rejection(settings({ ...VALID, sandbox: false }))).toContain("repositories.repo.settings.baseTests");
  });

  test("AC-4.4: a report path that is absolute, climbs out of the copy or is empty is rejected naming the report key; a relative one loads", async () => {
    for (const report of ["/etc/junit.xml", "../junit.xml", "reports/../../x.xml", ""]) {
      expect(await rejection(settings({ ...VALID, report }))).toContain("repositories.repo.settings.baseTests.report");
    }
    expect((await load(settings({ ...VALID, report: "reports/junit.xml" }))).repositories.repo!.settings.baseTests!.report).toBe("reports/junit.xml");
  });
});
