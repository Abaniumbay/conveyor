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
