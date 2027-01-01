import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

describe("the web dependencies' setup", () => {
  test("reads the gate files of the service's Conveyor home", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "conveyor-setup-wiring-"));
    bases.push(base);
    await mkdir(path.join(base, "scripts"), { recursive: true });
    await mkdir(path.join(base, "config"), { recursive: true });
    await writeFile(path.join(base, "scripts/wired.js"), "// WIRED_GATE_CODE");
    await writeFile(path.join(base, "config/conveyor.yaml"), `
settings: { database: ${base}/db.sqlite, logs: ${base}/logs, workspaces: ${base}/ws, artifacts: ${base}/art }
labels:
  stageTemplate: "conveyor:{stage}"
  states: { done: conveyor:done }
  metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" }
sources:
  github: { type: github }
stages:
  - id: build
    concurrency: 1
    actions: [{ task: workspace.ensure }]
    exit-gate: [{ id: wired, gate: "wired.js#check" }]
repositories:
  sample: { source: github, address: owner/sample, folder: /tmp/sample }
`);
    const config = await loadConfig(path.join(base, "config/conveyor.yaml"), undefined, { home: base });
    const store = await ConveyorStore.open(path.join(base, "conveyor.sqlite"));
    const web = webDependenciesOf(new ConveyorService(config, store, {} as never, { home: base }), {} as never, "operator");
    const gate = web.getSetup!().pipelines[0]!.stages[0]!.exitGates[0]!;
    expect(gate.code).toBe("// WIRED_GATE_CODE");
  });
});
