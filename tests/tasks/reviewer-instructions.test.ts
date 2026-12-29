import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const reviewer = () => readFile(path.join(import.meta.dir, "../../examples/config/instructions/reviewer.md"), "utf8");
const stepOf = (text: string, number: number) => {
  const start = text.indexOf(`\n${number}. `);
  const end = text.indexOf(`\n${number + 1}. `);
  return text.slice(start, end);
};

test("AC-22.1: a defect on a specific line must be anchored with path and line", async () => {
  const text = await reviewer();
  expect(stepOf(text, 7)).toContain("A defect on a specific line must be anchored with `path` and `line`");
  expect(stepOf(text, 7)).toContain("an unanchored comment is a change-level finding, only for an issue that belongs to no single line");
  expect(text).not.toContain("when it concerns a diff line");
});

test("AC-22.2: the previous head is no longer inferred from the findings; the range in the prompt and change.get is", async () => {
  const text = await reviewer();
  expect(text).not.toContain("The head you last reviewed is the `headSha` on your findings");
  expect(stepOf(text, 9)).toContain("`change.get` returns it as `reviewScope`");
  expect(stepOf(text, 9)).toContain("Your prompt states the review scope");
});

test("AC-26.1: every finding the implementer marked resolved is re-checked at the current head whatever the range", async () => {
  const step = stepOf(await reviewer(), 9);
  expect(step).toContain("Call `change.listFindings` and check every finding the implementer (Kaveh, or Jamshid) marked resolved");
  expect(step).toContain("marked resolved (as fixed or as invalid, with the reply) against the code at the current head");
  expect(step).toContain("even when the fix or the finding lies outside the new range");
  expect(step).toContain("record a new finding");
});

test("AC-26.2: it names routes change.comment accepts for a fix that does not hold, and none it refuses", async () => {
  const step = stepOf(await reviewer(), 9);
  expect(step).toContain("as a change-level finding (no `path`)");
  expect(step).toContain("type `security`");
  expect(step).toContain("`change.comment` refuses a new finding anchored to a line outside the range");
  expect(step).toContain("a `security` finding is the only exception");
});

test("AC-22.1/AC-26.2: step 7 and step 9 agree: a line defect is anchored, except an earlier fix that fails outside the range", async () => {
  const text = await reviewer();
  expect(stepOf(text, 7)).toContain("The one exception to the anchor is an earlier fix that does not hold on a line outside the re-review range");
  expect(stepOf(text, 7)).toContain("report it as step 9 says");
  expect(stepOf(text, 9)).toContain("how step 7 lets you report an earlier fix that does not hold on a line outside the range");
});

test("AC-32.1: the reviewer approves every verified non-manual criterion for the current head in one criterionIds call", async () => {
  const text = await reviewer();
  const step = stepOf(text, 10);
  for (const part of ["change.checkCriterion", "criterionIds", "in one call", "non-manual", "current head", "Do not approve a criterion explicitly marked manual or post-deployment"]) expect(step).toContain(part);
  expect(step).not.toContain("as soon as you trace");
  expect(step).not.toContain("do not wait for the remaining criteria");
  const { BUILTIN_FILES } = await import("../../src/config/builtin");
  expect(BUILTIN_FILES["instructions/reviewer.md"]).toBe(text);
});
