import { describe, expect, test } from "bun:test";
import { formatSince } from "../../../src/web/app/format";

describe("formatSince", () => {
  test("shows seconds alone under a minute", () => {
    expect(formatSince(42)).toBe("42s");
  });

  test("shows minutes and two-digit seconds under an hour", () => {
    expect(formatSince(41 * 60 + 7)).toBe("41m 07s");
  });

  test("shows hours, minutes and seconds under a day", () => {
    expect(formatSince(3_600 + 45 * 60 + 3)).toBe("1h 45m 03s");
  });

  test("shows days and hours past a day", () => {
    expect(formatSince(2 * 86_400 + 3 * 3_600 + 59)).toBe("2d 3h");
  });

  test("treats a time ahead or an unusable value as no time", () => {
    expect(formatSince(-5)).toBe("0s");
    expect(formatSince(Number.NaN)).toBe("0s");
  });
});
