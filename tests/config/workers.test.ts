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
    expect(await workers({ url })).toEqual({ listen: "127.0.0.1:7789", url, heartbeatMs: 15_000, leaseMs: 300_000, machines: {} });
  });

  test("AC-1.3 a named worker needs no key, and only publicRepositories, slots, memory and cpus are left", async () => {
    expect((await workers({ url, machines: { pi: {} } }))?.machines).toEqual({ pi: { publicRepositories: false } });
    const machine = (await workers({ url, machines: { pi: { publicRepositories: true, slots: 1, memory: "1GiB", cpus: 2 } } }))?.machines.pi;
    expect(machine).toEqual({ publicRepositories: true, slots: 1, memory: 1024 ** 3, cpus: 2 });
    expect(machine).not.toHaveProperty("labels");
    expect(machine).not.toHaveProperty("repositories");
    expect((await workers({ url }))?.machines).toEqual({});
  });

  test("AC-1.1 machine labels were removed", async () => {
    const error = await workers({ url, machines: { pi: { labels: ["arm"] } } }).then(() => "", (thrown: Error) => thrown.message);
    expect(error).toContain("workers.machines.pi.labels");
    expect(error).toContain("machine labels were removed");
    expect(error).not.toContain("Unrecognized key");
  });

  test("AC-1.2 the path names the machine that sets labels, also an empty list beside valid keys", async () => {
    const error = await workers({ url, machines: { arm: { slots: 1, labels: [] }, pi: { publicRepositories: true } } }).then(() => "", (thrown: Error) => thrown.message);
    expect(error).toContain("workers.machines.arm.labels");
    expect(error).not.toContain("workers.machines.pi");
  });

  test("AC-2.1 per-machine repository lists were removed, and a listed name is no longer checked", async () => {
    for (const repositories of [["repo"], ["missing"]]) {
      const error = await workers({ url, machines: { pi: { repositories } } }).then(() => "", (thrown: Error) => thrown.message);
      expect(error).toContain("workers.machines.pi.repositories");
      expect(error).toContain("per-machine repository lists were removed");
      expect(error).not.toContain("unknown repository");
    }
  });

  test("AC-2.2 an empty list is refused too, and both removed keys are reported", async () => {
    const error = await workers({ url, machines: { pi: { repositories: [], labels: ["x"] } } }).then(() => "", (thrown: Error) => thrown.message);
    expect(error).toContain("workers.machines.pi.repositories");
    expect(error).toContain("workers.machines.pi.labels");
  });

  test("AC-2.3 an unknown key and an unreadable amount of memory are still refused, as before", async () => {
    const unknown = await workers({ url, machines: { pi: { repository: "app" } } }).then(() => "", (thrown: Error) => thrown.message);
    expect(unknown).toContain("repository");
    expect(unknown).not.toContain("removed");
    const memory = await workers({ url, machines: { pi: { memory: "4 gigabytes" } } }).then(() => "", (thrown: Error) => thrown.message);
    expect(memory).toContain("such as 512MiB or 4GiB");
    expect(memory).not.toContain("removed");
  });

  test("an unencrypted address, another path, a short lease and an unknown key are refused", async () => {
    await expect(workers({ url: "ws://workers.example.com/worker" })).rejects.toThrow("must start with wss://");
    await expect(workers({ url: "wss://workers.example.com/" })).rejects.toThrow("must end with /worker");
    await expect(workers({ url, heartbeat: "15s", lease: "1m" })).rejects.toThrow("at least 6 heartbeats");
    await expect(workers({ url, token: "x" })).rejects.toThrow();
    await expect(workers({})).rejects.toThrow("url");
  });
});
