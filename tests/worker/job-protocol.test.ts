import { describe, expect, test } from "bun:test";

import { outputSchema } from "../../src/worker/job-protocol";

describe("the end of a job, as the coordinator parses it", () => {
  test("AC-1.9: the recorded peak is optional and a positive whole number; a job end without it means the peak is not known", () => {
    expect(outputSchema.parse({ exit: 1, memoryKilled: true, memoryPeak: 62914560 })).toEqual({ exit: 1, memoryKilled: true, memoryPeak: 62914560 });
    const older = outputSchema.parse({ exit: 1, memoryKilled: true });
    expect(older).toEqual({ exit: 1, memoryKilled: true });
    expect("memoryPeak" in older).toBe(false);
    expect(outputSchema.parse({ exit: 0 })).toEqual({ exit: 0 });
    expect(outputSchema.safeParse({ exit: 0, memoryKilled: true, memoryPeak: -1 }).success).toBe(false);
    expect(outputSchema.safeParse({ exit: 0, memoryKilled: true, memoryPeak: 1.5 }).success).toBe(false);
  });
});

describe("the end of a job that found no shell", () => {
  test("AC-1.1: shellMissing is the literal true next to an exit and is refused as false", () => {
    expect(outputSchema.parse({ exit: 1, shellMissing: true })).toEqual({ exit: 1, shellMissing: true });
    expect(outputSchema.safeParse({ exit: 1, shellMissing: false }).success).toBe(false);
  });
});
