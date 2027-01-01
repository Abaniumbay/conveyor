import { describe, expect, test } from "bun:test";

import { formatDuration, formatUsage, reasonSummary } from "../../src/web/format";

describe("formatDuration", () => {
  test("uses readable seconds, minutes, and hours", () => {
    expect(formatDuration(1_000)).toBe("1 second");
    expect(formatDuration(59_600)).toBe("1 minute");
    expect(formatDuration(90_000)).toBe("1 minute 30 seconds");
    expect(formatDuration(5_070_000)).toBe("1 hour 24 minutes 30 seconds");
  });
});

describe("formatUsage", () => {
  const usage = { runs: 444, amount: 0, unavailableRuns: 444, inputTokens: 601_222_369, outputTokens: 2_009_500, cachedTokens: 575_658_240 };

  test("AC-6.1: a run-less price says price unknown, and tokens are unchanged", () => {
    const text = formatUsage(usage)!;
    expect(text).toBe("price unknown · 601M in (576M cached) · 2.0M out · 444 runs");
    expect(text).not.toContain("$");
  });

  test("AC-6.1: a dollar amount is an estimate at API prices and keeps small numbers exact", () => {
    expect(formatUsage({ runs: 1, amount: 0.0123, unavailableRuns: 0, inputTokens: 950, outputTokens: 12_345, cachedTokens: 0 }))
      .toBe("$0.0123 (estimate at API prices, not a subscription charge) · 950 in · 12K out · 1 run");
  });

  test("AC-6.1: a total with some unpriced runs shows the known part marked incomplete", () => {
    const text = formatUsage({ runs: 3, amount: 0.5, unavailableRuns: 1, inputTokens: 10, outputTokens: 10, cachedTokens: 0 })!;
    expect(text).toContain("$0.5000");
    expect(text).toContain("incomplete");
  });

  test("is empty without runs", () => {
    expect(formatUsage({ ...usage, runs: 0 })).toBeNull();
  });
});

describe("reasonSummary", () => {
  test("keeps a short one-paragraph reason as it is", () => {
    expect(reasonSummary("The agent needs the API key rotated")).toBe("The agent needs the API key rotated");
  });

  test("keeps only the first paragraph of a reason that quotes logs after it", () => {
    const reason = "The same required CI failure repeated. Another automatic retry will not fix it.\n\nFirst failure: https://example.com/pull/1 at abc1234.\n\n```\n(fail) a test\n```";
    expect(reasonSummary(reason)).toBe("The same required CI failure repeated. Another automatic retry will not fix it.");
  });

  test("cuts a long first paragraph at the limit with an ellipsis", () => {
    const summary = reasonSummary("word ".repeat(200), 100);
    expect(summary.length).toBe(100);
    expect(summary.endsWith("…")).toBe(true);
  });
});
