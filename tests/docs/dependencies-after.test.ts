import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

async function expectDocumented(file: string): Promise<void> {
  const text = await readFile(file, "utf8");
  expect(text).toContain("`after`");
  expect(text).toContain("closed or done");
  expect(text).toMatch(/pipeline (has|lacks) (no|the) stage/);
  expect(text).toContain("sent back");
  expectPassedRule(text);
}

/** Only a dependent that passed the check is not stopped by a blocker sent back; one that reached a later stage without it waits. */
function expectPassedRule(text: string): void {
  const paragraph = text.split("\n").find((line) => line.includes("sent back") && line.includes("`item.dependenciesMet`")) ?? "";
  expect(paragraph).toContain("passed the check");
  expect(paragraph).toMatch(/recorded pass/);
  expect(paragraph).toMatch(/move out of (the check's|that) stage/);
  expect(paragraph).toContain("created at `next`");
  expect(paragraph).toContain("waits for its blockers");
  expect(text).not.toContain("already past the check is not stopped");
}

describe("item.dependenciesMet after is documented", () => {
  test("AC-9.1 docs/configuration.md states the option, the default, the cross-pipeline rule and the sent-back rule (AC-7.2)", async () => {
    await expectDocumented("docs/configuration.md");
  });

  test("AC-9.1 docs/tasks.md states the option, the default, the cross-pipeline rule and the sent-back rule (AC-7.3)", async () => {
    await expectDocumented("docs/tasks.md");
  });

  test("AC-7.1: SPEC.md states that only a dependent that passed the check is not stopped", async () => {
    const text = await readFile("SPEC.md", "utf8");
    expectPassedRule(text);
    expect(text).not.toContain("is never held or stopped for it");
  });
});
