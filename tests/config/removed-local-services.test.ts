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
