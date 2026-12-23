import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");
const FRAGMENT = path.join(ROOT, "changes/954-local-services-removed.md");

// Releasing consumes the fragment, so the check applies only while it is pending.
test.skipIf(!existsSync(FRAGMENT))("AC-5.4: the removal is announced by a breaking Removed fragment that tells operators what to do before upgrading", async () => {
  const fragment = await readFile(FRAGMENT, "utf8");
  expect(fragment).toMatch(/^---\nsection: Removed\nbreaking: true\n---\n/);
  expect(fragment).toContain("agentEgress.localServices");
  expect(fragment).toContain("repository `services`");
  expect(fragment).toContain("conveyor config migrate");
  expect(fragment).toContain("before you upgrade");
});
