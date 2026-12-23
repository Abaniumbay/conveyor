import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");

test("AC-5.1: localServices appears only in the schema entry that rejects the removed key and in the migration that drops it", async () => {
  const holders: string[] = [];
  for (const pattern of ["src/**/*.ts", "scripts/**/*.ts"]) {
    for await (const file of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
      if ((await readFile(path.join(ROOT, file), "utf8")).includes("localServices")) holders.push(file);
    }
  }
  expect(holders.sort()).toEqual(["src/config/migrate.ts", "src/config/schema.ts"]);
});

test("AC-5.4: the removal is announced by a breaking Removed fragment that tells operators what to do before upgrading", async () => {
  const fragment = await readFile(path.join(ROOT, "changes/954-local-services-removed.md"), "utf8");
  expect(fragment).toMatch(/^---\nsection: Removed\nbreaking: true\n---\n/);
  expect(fragment).toContain("agentEgress.localServices");
  expect(fragment).toContain("repository `services`");
  expect(fragment).toContain("conveyor config migrate");
  expect(fragment).toContain("before you upgrade");
});
