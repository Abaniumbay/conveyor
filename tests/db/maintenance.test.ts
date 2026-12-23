import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import { compactDatabase } from "../../src/db/maintenance";
import { ConveyorStore } from "../../src/db/store";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function database(ballast: boolean): Promise<string> {
  const directory = await shortTemporaryDirectory("conveyor-maint-");
  directories.push(directory);
  const file = path.join(directory, "conveyor.sqlite");
  const store = await ConveyorStore.open(file);
  if (ballast) {
    store.sqlite().exec("CREATE TABLE ballast(payload BLOB)");
    const insert = store.sqlite().query("INSERT INTO ballast VALUES (zeroblob(65536))");
    for (let index = 0; index < 100; index += 1) insert.run();
    store.sqlite().exec("DROP TABLE ballast; PRAGMA wal_checkpoint(TRUNCATE)");
  }
  store.close();
  return file;
}

describe("compactDatabase", () => {
  test("AC-1.2 compacts a database with free pages and leaves no stray files", async () => {
    const file = await database(true);
    const size = (await stat(file)).size;
    const result = compactDatabase(file);
    expect(result.bytesBefore).toBe(size);
    expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
    expect((await stat(file)).size).toBe(result.bytesAfter);
    expect(result.integrity).toBe("ok");
    expect((await readdir(path.dirname(file))).filter((name) => !/^conveyor\.sqlite(-wal|-shm)?$/.test(name))).toEqual([]);
  });

  test("AC-1.2 a database with nothing reclaimable stays valid and does not grow", async () => {
    const file = await database(false);
    const before = (await stat(file)).size;
    const result = compactDatabase(file);
    expect(result.bytesAfter).toBeLessThanOrEqual(before);
    const raw = new Database(file, { readonly: true });
    expect(raw.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    raw.close();
  });
});
