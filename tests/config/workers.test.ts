import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../../src/config/load";
import { PLUGINS } from "../../src/plugins";
import { createTaskRegistry } from "../../src/tasks/catalogue";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function workers(declared?: Record<string, unknown>) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-workers-"));
  directories.push(directory);
  const file = path.join(directory, "conveyor.yaml");
  await writeFile(file, JSON.stringify({
    settings: { database: `${directory}/db.sqlite`, logs: `${directory}/logs`, workspaces: `${directory}/workspaces`, artifacts: `${directory}/artifacts` },
    labels: { stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    ...(declared ? { workers: declared } : {}),
  }));
  return (await loadConfig(file, createTaskRegistry(), { plugins: PLUGINS })).workers;
}

describe("the worker endpoint", () => {
  const url = "wss://workers.example.com/worker";

  test("is off unless it is configured", async () => {
    expect(await workers()).toBeUndefined();
  });

  test("needs only its address", async () => {
    expect(await workers({ url })).toEqual({ listen: "127.0.0.1:7789", url, heartbeatMs: 15_000, leaseMs: 300_000 });
  });

  test("an unencrypted address, another path, a short lease and an unknown key are refused", async () => {
    await expect(workers({ url: "ws://workers.example.com/worker" })).rejects.toThrow("must start with wss://");
    await expect(workers({ url: "wss://workers.example.com/" })).rejects.toThrow("must end with /worker");
    await expect(workers({ url, heartbeat: "15s", lease: "1m" })).rejects.toThrow("at least 6 heartbeats");
    await expect(workers({ url, token: "x" })).rejects.toThrow();
    await expect(workers({})).rejects.toThrow("url");
  });
});
