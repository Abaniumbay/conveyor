import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ScopedMcpFactory } from "../../src/app/runtime";
import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { GitHubAdapter } from "../../src/plugins/github/shared/adapter";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { npmPackage, registryPlugins, ScriptedRegistries } from "../support/registry-world";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test("AC-1.5: an agent's granted release.latest reaches the service's registry plugins", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-service-registries-"));
  directories.push(root);
  await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
web: {}
sources: { github: { type: github } }
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    stages:
      - id: implementation
        concurrency: 1
        actions: []
        exit-gate: [{ task: item.criteriaDefined }]
repositories:
  repo:
    source: github
    address: owner/my-app
    folder: ${root}
    pipeline: default
`);
  const config = await loadConfig(path.join(root, "config.yml"), createTaskRegistry());
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://example.test/7", title: "Versions", body: "",
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const registries = new ScriptedRegistries({ "https://registry.npmjs.org/left-pad": npmPackage({ "1.3.0": "2024-03-01T10:00:00.000Z" }) });
  const github = new GitHubAdapter({ request: async () => { throw new Error("GitHub is not asked"); } }, "conveyor");
  const service = new ConveyorService(config, store, github, { plugins: registryPlugins(config, registries) });

  const factory = (service as unknown as { mcpFactory(): ScopedMcpFactory }).mcpFactory();
  const lease = await factory.create({
    runId: "run-1", stageId: "implementation",
    context: { issue: store.getIssue("i1")!, repository: { id: "repo", address: "owner/my-app", folder: root, baseBranch: "main" }, workspace: null, sourceGuidance: "g" } as never,
    allowedTools: ["release.latest"], actor: { id: "k", name: "K", title: "Implementer" },
  });
  const { token } = (JSON.parse(await readFile(path.join(root, "artifacts/run-1/mcp-context.json"), "utf8")) as { control: { token: string } }).control;
  expect(await service.handleMcp({ tool: "release.latest", input: { source: { kind: "npm", name: "left-pad" } } }, token)).toMatchObject({
    source: { kind: "npm", name: "left-pad" }, versions: [{ version: "1.3.0", publishedAt: "2024-03-01T10:00:00.000Z" }],
  });
  expect(store.releaseLookups().list("i1")).toHaveLength(1);
  await lease.close();
  await service.close();
});
