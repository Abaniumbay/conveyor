import { describe, expect, test } from "bun:test";

import { producerResultSchema } from "../../src/runner/result";

const option = (label: string, recommended = false, recommendedReason: string | null = null) => ({ label, description: `${label} does this.`, recommended, recommendedReason });
const OPTIONS = [
  { label: "Use the old table", description: "Keeps the old schema.", recommended: true, recommendedReason: "Smallest change." },
  { label: "Rename it", description: "Renames the table.", recommended: false, recommendedReason: null },
  { label: "Split it", description: "Two tables.", recommended: false, recommendedReason: null },
];
const stopExplanation = (options: Array<{ label: string; description: string; recommended: boolean; recommendedReason: string | null }> = OPTIONS) => ({ cause: "The database migration needs a decision.", options });
const failure = (extra: Record<string, unknown> = {}) => ({ version: 1, outcome: "failure", status: "blocked", summary: "s", reason: "r", metrics: {}, artifacts: [], ...extra });

/** The issues of a refused result, as `path: message` lines. */
function issues(result: unknown): string[] {
  const parsed = producerResultSchema.safeParse(result);
  if (parsed.success) throw new Error("the result was accepted");
  return parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("a failure result's stop explanation", () => {
  test("AC-14.1: a failure with a cause and three options, one recommended with its reason, is valid and kept intact", () => {
    const parsed = producerResultSchema.safeParse(failure({ stopExplanation: stopExplanation() }));
    expect(parsed.success).toBe(true);
    expect(parsed.data?.stopExplanation).toEqual(stopExplanation());
  });

  test("AC-14.2: exactly two and exactly four options are both valid", () => {
    expect(producerResultSchema.safeParse(failure({ stopExplanation: stopExplanation([option("A", true, "Why."), option("B")]) })).success).toBe(true);
    expect(producerResultSchema.safeParse(failure({ stopExplanation: stopExplanation([option("A"), option("B"), option("C", true, "Why."), option("D")]) })).success).toBe(true);
  });

  test("AC-14.7: a recommended option without its reason (null or blank) is refused inside the options", () => {
    for (const reason of [null, "", "   "]) {
      const found = issues(failure({ stopExplanation: stopExplanation([option("A", true, reason), option("B")]) }));
      expect(found.some((line) => line.startsWith("stopExplanation.options"))).toBe(true);
    }
  });

  test("AC-15.1: one option, and no option, are refused naming the stop explanation's options", () => {
    for (const options of [[option("A", true, "Why.")], []]) {
      expect(issues(failure({ stopExplanation: stopExplanation(options) })).every((line) => line.startsWith("stopExplanation.options"))).toBe(true);
    }
  });

  test("AC-16.1: five options are refused under the stop explanation's options", () => {
    const five = [option("A", true, "Why."), option("B"), option("C"), option("D"), option("E")];
    const found = issues(failure({ stopExplanation: stopExplanation(five) }));
    expect(found).toEqual([expect.stringMatching(/^stopExplanation\.options: Give at most four options/)]);
  });

  test("AC-17.1: no recommended option is refused and the message says one must be recommended", () => {
    const found = issues(failure({ stopExplanation: stopExplanation([option("A"), option("B"), option("C")]) }));
    expect(found.join("\n")).toMatch(/recommend/i);
    expect(found.every((line) => line.startsWith("stopExplanation.options"))).toBe(true);
  });

  test("AC-18.1: two recommended options are refused and the message says exactly one must be recommended", () => {
    const found = issues(failure({ stopExplanation: stopExplanation([option("A", true, "Why."), option("B", true, "Why.")]) }));
    expect(found.join("\n")).toMatch(/Recommend exactly one option/i);
  });

  test("AC-19.1: a failure without a stop explanation, absent or null, is still valid and otherwise unchanged", () => {
    for (const result of [failure(), failure({ stopExplanation: null })]) {
      const parsed = producerResultSchema.safeParse(result);
      expect(parsed.success).toBe(true);
      expect(parsed.data?.stopExplanation ?? null).toBeNull();
      expect(parsed.data).toMatchObject({ outcome: "failure", status: "blocked", summary: "s", reason: "r", metrics: {}, artifacts: [] });
    }
  });
});

describe("a stop option the owner can always choose", () => {
  test("refuses an option whose description would not fit the conversation message the choice becomes", () => {
    const long = { label: "Long", description: "x".repeat(2_501), recommended: true, recommendedReason: "Why." };
    expect(issues(failure({ stopExplanation: stopExplanation([long, option("B")]) })).some((path) => path.startsWith("stopExplanation.options"))).toBe(true);
    const fits = { ...long, description: "x".repeat(2_500) };
    expect(producerResultSchema.safeParse(failure({ stopExplanation: stopExplanation([fits, option("B")]) })).success).toBe(true);
  });
});
