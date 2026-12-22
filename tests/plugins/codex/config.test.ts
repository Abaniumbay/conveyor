import { describe, expect, test } from "bun:test";

import { approvalArguments, codexAgentSettingsSchema } from "../../../src/plugins/codex/config";

describe("codexAgentSettingsSchema", () => {
  test("an agent cannot set the approval policy or reviewer, but other settings pass", () => {
    for (const key of ["approval_policy", "approvals_reviewer"]) {
      const result = codexAgentSettingsSchema.safeParse({ [key]: "user" });
      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]?.path).toEqual([key]);
        expect(result.error.issues[0]?.message).toContain("is set by Conveyor");
      }
    }
    expect(codexAgentSettingsSchema.safeParse({ model_verbosity: "low" }).success).toBe(true);
  });
});

describe("approvalArguments", () => {
  test("never asks and never uses a human reviewer with automatic approvals; nothing without", () => {
    const args = approvalArguments(true);
    expect(args.filter((arg) => arg === "-c")).toHaveLength(2);
    expect(args).toContain('approval_policy="never"');
    expect(args.filter((arg) => arg.startsWith("approvals_reviewer="))).toHaveLength(1);
    expect(args).not.toContain('approvals_reviewer="user"');
    expect(approvalArguments(false)).toEqual([]);
  });
});
