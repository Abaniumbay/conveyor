// The package registries, scripted at the HTTP edge, behind the shipped plugins and the release tools.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { ConveyorConfig } from "../../src/config/load";
import { pluginContext, PluginRegistry } from "../../src/core/plugins";
import type { ReleaseLookup, ReleaseVersion } from "../../src/db/release-lookups";
import { ConveyorStore } from "../../src/db/store";
import { PLUGINS } from "../../src/plugins";
import { registryFetch, type RegistryFetch } from "../../src/plugins/registry/http";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";

export const REGISTRY_NOW = "2026-12-21T12:00:00.000Z";

/** The document a registry serves at a URL, or how it answers instead. */
export type ScriptedAnswer = { json: unknown } | { respond: (headers: Record<string, string>) => Response } | { error: Error };

/** Answers for the registries by exact URL; anything else is a 404. */
export class ScriptedRegistries {
  readonly requests: Array<{ url: string; headers: Record<string, string> }> = [];

  constructor(readonly answers: Record<string, ScriptedAnswer>) {}

  readonly fetch: RegistryFetch = async (url, { headers }) => {
    this.requests.push({ url, headers });
    const answer = this.answers[url] ?? { respond: () => new Response("Not found", { status: 404 }) };
    if ("error" in answer) throw answer.error;
    return "respond" in answer ? answer.respond(headers) : Response.json(answer.json);
  };
}

/** The shipped plugins, with the registries sharing the scripted HTTP edge. */
export function registryPlugins(config: ConveyorConfig, registries: ScriptedRegistries): PluginRegistry {
  const context = pluginContext(config);
  registryFetch(context, () => registries.fetch);
  return new PluginRegistry(PLUGINS, context);
}

export async function registryWorld(answers: Record<string, ScriptedAnswer>) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-registry-"));
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "One",
    body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const registries = new ScriptedRegistries(answers);
  const plugins = registryPlugins({} as ConveyorConfig, registries);
  const [packageRegistries, imageRegistries] = [plugins.packageRegistries(), plugins.imageRegistries()];
  const tasks = createTaskRegistry();
  const call = (name: string, input: unknown): Promise<TaskResult> => {
    const deps = { store, issueId: "i1", packageRegistries, imageRegistries, clock: () => new Date(REGISTRY_NOW), run: { id: "run-1", actor: null } } as unknown as TaskDeps;
    return runTask(tasks.require(name), { config: {}, context: {}, deps, input, actor: "kaveh", instance: { id: name, stage: "implementation", idempotencyKey: "k", resumed: false } });
  };
  const latest = (kind: string, name: string, options: Record<string, unknown> = {}) => call("release.latest", { source: { kind, name }, ...options });
  return {
    requests: registries.requests,
    latest,
    image: (reference: string, platforms: string[] = ["linux/amd64"]) => call("release.latest", { source: { kind: "image", reference, platforms } }),
    /** The versions a successful lookup returns. */
    versions: async (...input: Parameters<typeof latest>) => (outputOf(await latest(...input)) as { versions: ReleaseVersion[] }).versions,
    lookups: async () => (outputOf(await call("release.listLookups", {})) as { lookups: ReleaseLookup[] }).lookups,
    close: async () => {
      store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export type RegistryWorld = Awaited<ReturnType<typeof registryWorld>>;

export const names = (versions: ReleaseVersion[]) => versions.map((version) => version.version);

export const outputOf = (result: TaskResult): unknown => {
  if (result.status !== "pass") throw new Error(`expected a pass, got ${JSON.stringify(result)}`);
  return result.output;
};

export const failureOf = (result: TaskResult): string => {
  if (result.status !== "fail") throw new Error(`expected a failure, got ${JSON.stringify(result)}`);
  return result.message;
};

// Each registry's document, reduced to the shape its real answers have.

export const npmPackage = (times: Record<string, string | null>, latest?: string): ScriptedAnswer => ({ json: {
  "dist-tags": { latest: latest ?? Object.keys(times)[0] },
  versions: Object.fromEntries(Object.keys(times).map((version) => [version, { version }])),
  time: {
    created: "2015-01-01T00:00:00.000Z", modified: "2026-12-01T00:00:00.000Z",
    ...Object.fromEntries(Object.entries(times).filter(([, time]) => time !== null)),
  },
} });

export interface PypiFile { yanked: boolean; upload_time_iso_8601: string | null }
export const pypiFile = (uploaded: string | null = "2024-01-01T00:00:00.123456Z", yanked = false): PypiFile => ({ yanked, upload_time_iso_8601: uploaded });
export const pypiPackage = (releases: Record<string, PypiFile[]>): ScriptedAnswer => ({ json: { info: { version: Object.keys(releases)[0] }, releases } });

export interface CratesVersion { num: string; yanked: boolean; created_at?: string }
export const crate = (num: string, created_at = "2024-01-01T00:00:00.123456Z", yanked = false): CratesVersion => ({ num, yanked, created_at });
export const cratesPackage = (...versions: CratesVersion[]): ScriptedAnswer => ({ json: { crate: { max_version: versions[0]?.num }, versions } });

export interface PubVersion { version: string; published?: string; retracted?: true }
export const pubVersion = (version: string, published = "2024-01-01T00:00:00.123456Z", retracted = false): PubVersion => ({ version, published, ...(retracted ? { retracted } : {}) });
export const pubPackage = (...versions: PubVersion[]): ScriptedAnswer => ({ json: { latest: versions[0], versions } });

export interface EspressifVersion { version: string; created_at?: string; yanked_at: string | null }
export const component = (version: string, created_at = "2024-01-01T00:00:00.123456+00:00", yanked = false): EspressifVersion =>
  ({ version, created_at, yanked_at: yanked ? "2024-06-01T00:00:00.123456+00:00" : null });
export const espressifComponent = (...versions: EspressifVersion[]): ScriptedAnswer => ({ json: { created_at: "2020-11-10T09:43:31.003032+00:00", versions } });
