import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { referenceConfigDirectory } from "../config/reference-fixture";
import { webDependenciesOf } from "../support/dashboard";

const bases: string[] = [];
afterEach(async () => {
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

describe("the web dependencies' reports", () => {
  test("a report covers the chosen repositories, and refuses a list that names an unknown one", async () => {
    const { directory, base } = await referenceConfigDirectory();
    bases.push(base);
    const config = await loadConfig(directory);
    const store = await ConveyorStore.open(path.join(base, "conveyor.sqlite"));
    const web = webDependenciesOf(new ConveyorService(config, store, {} as never), {} as never, "operator");
    const [first] = Object.keys(config.repositories);
    expect(first).toBeDefined();
    const scope = { period: "30d" as const, repository: null, range: null };

    expect((await web.getReport!({ ...scope, repositories: [first!] }))?.selected).toEqual([first!]);
    expect(await web.getReport!({ ...scope, repositories: [first!, "not-configured"] })).toBeNull();
    expect(await web.getReportDrilldown!({ ...scope, repositories: ["not-configured"], figure: "cohort", value: null })).toBeNull();
  });
});
