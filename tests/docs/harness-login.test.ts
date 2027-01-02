import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { HARNESS_LOGIN_CHECK_INTERVAL_MS } from "../../src/app/harness-login";

const ROOT = path.join(import.meta.dir, "../..");
const text = async (file: string) => (await readFile(path.join(ROOT, file), "utf8")).replace(/\s+/g, " ");

describe("the harness login documentation", () => {
  test("operations.md says how a failed login is recognised, what items do, how often it is checked and the single notification", async () => {
    const doc = await text("docs/operations.md");
    expect(doc).toContain("Failed to refresh token status=401");
    expect(doc).toContain("OAuth session expired and could not be refreshed");
    expect(doc).toContain("falls back to that agent");
    expect(doc).toContain("waits with the reason");
    expect(doc).toContain(`checks the login every ${HARNESS_LOGIN_CHECK_INTERVAL_MS / 60_000} minutes`);
    expect(doc).toContain("continues by itself");
    expect(doc).toContain("one notification");
  });

  test("dashboard.md and SPEC.md say where the harness, since when and the waiting count show", async () => {
    const dashboard = await text("docs/dashboard.md");
    expect(dashboard).toContain("System attention");
    expect(dashboard).toMatch(/the harness, since when, and how many items wait for it/);
    expect(await text("SPEC.md")).toContain("Failed to refresh token status=401");
  });
});
