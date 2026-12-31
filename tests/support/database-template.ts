// Every new database runs all the migrations, about 50 ms of work that thousands of tests repeat. Tests start from a copy
// of one migrated database instead: `ConveyorStore.open` then finds it at the latest schema. A test that brings its own
// database (an older schema, a damaged file) is left alone, so migrations are still run by the tests about them.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { migrations } from "../../src/db/migrations";
import { ConveyorStore } from "../../src/db/store";

const openStore = ConveyorStore.open.bind(ConveyorStore);
// Named for the migrations' text, so a changed migration never meets an older copy.
const fingerprint = createHash("sha256").update(JSON.stringify(migrations)).digest("hex").slice(0, 16);
const template = path.join(tmpdir(), `conveyor-test-schema-${fingerprint}.sqlite`);

async function buildTemplate(): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "conveyor-test-schema-"));
  const file = path.join(directory, "conveyor.sqlite");
  // Closing the last connection folds the write-ahead log into the database file.
  (await openStore(file)).close();
  renameSync(file, template);
  rmSync(directory, { recursive: true, force: true });
}

ConveyorStore.open = async (filename, options) => {
  if (filename !== ":memory:" && !existsSync(filename)) {
    if (!existsSync(template)) await buildTemplate();
    mkdirSync(path.dirname(filename), { recursive: true });
    copyFileSync(template, filename);
  }
  return openStore(filename, options);
};
