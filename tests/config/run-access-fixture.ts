import { afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../../src/config/load";
import { PLUGINS } from "../../src/plugins";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

export type Lists = Record<string, unknown>;
export interface Levels {
  root?: Lists;
  /** Per repository: its `settings` lists, extra keys of the repository, and its stages' ids. */
  repositories?: Record<string, { settings?: Lists; extra?: Record<string, unknown>; stages?: string[] }>;
  /** `settings` lists of the stage with this id, in every repository unless `stagesOf` says otherwise. */
  stages?: Record<string, Lists>;
  /** Stage lists of one repository only, by repository then stage id. */
  stagesOf?: Record<string, Record<string, Lists>>;
  harnesses?: Record<string, Lists>;
  agents?: Record<string, { settings?: Lists; extra?: Record<string, unknown>; harness?: string }>;
}

/** `{dir}` in any value stands for the directory the configuration is written to. */
function configuration(levels: Levels, directory: string): string {
  const repositories = levels.repositories ?? { repo: {} };
  const agents = levels.agents ?? { worker: {} };
  return JSON.stringify({
    settings: { database: `${directory}/state/conveyor.sqlite`, logs: `${directory}/state/logs`, workspaces: `${directory}/state/workspaces`, artifacts: `${directory}/state/artifacts`, ...levels.root },
    labels: { stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    sources: { github: { type: "github" } },
    runners: {
      claude: { type: "claude-code", ...(levels.harnesses?.claude ? { settings: levels.harnesses.claude } : {}) },
      codex: { type: "codex", ...(levels.harnesses?.codex ? { settings: levels.harnesses.codex } : {}) },
    },
    agents: Object.fromEntries(Object.entries(agents).map(([id, agent]) => [id, {
      runner: agent.harness ?? "claude",
      instructions: "/tmp/worker.md",
      workspaceAccess: "workspace-write",
      network: true,
      ...(agent.settings ? { settings: agent.settings } : {}),
      ...agent.extra,
    }])),
    repositories: Object.fromEntries(Object.entries(repositories).map(([id, repository]) => [id, {
      source: "github", address: `owner/${id}`, folder: `/tmp/${id}`, pipeline: id,
      ...(repository.settings ? { settings: repository.settings } : {}),
      ...repository.extra,
    }])),
    pipelines: Object.fromEntries(Object.entries(repositories).map(([id, repository]) => [id, {
      stages: (repository.stages ?? ["implementation", "review"]).map((stage) => {
        const lists = levels.stagesOf?.[id]?.[stage] ?? (levels.stagesOf ? undefined : levels.stages?.[stage]);
        return {
          id: stage, concurrency: 1,
          ...(lists ? { settings: lists } : {}),
          actions: [{ task: "agent.run", with: { agent: Object.keys(agents)[0] } }],
          "exit-gate": [{ task: "change.mergeable" }],
        };
      }),
    }])),
  }).replaceAll("{dir}", directory);
}

export async function load(levels: Levels) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-run-access-"));
  directories.push(directory);
  await writeFile(path.join(directory, "config.yml"), configuration(levels, directory));
  const config = await loadConfig(directory, null, { plugins: PLUGINS });
  return Object.assign(config, { warnings: config.warnings ?? [], location: directory });
}

export async function rejection(levels: Levels): Promise<string> {
  try {
    await load(levels);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the configuration loaded");
}
