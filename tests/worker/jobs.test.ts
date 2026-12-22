import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { localBackend } from "../../src/execution/local";
import { WorkerJobs } from "../../src/worker/jobs";
import { WorkerRepositories } from "../../src/worker/repositories";
import { WorkerStorage } from "../../src/worker/storage";
import { fakePodman } from "../support/fake-podman";

const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  process.env.PATH = originalPath;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const OWNER = "worker-1";

async function start() {
  const root = await mkdtemp(path.join(tmpdir(), "cv-jobs-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const open = async () => WorkerJobs.open({
    root: path.join(root, "runs"), repositories: await WorkerRepositories.open(root), storage: await WorkerStorage.open(root), backend: localBackend, owner: OWNER, user: { uid: 1000, gid: 1000 },
    leases: { hold: () => undefined, open: () => { throw new Error("no connection"); } }, harnesses: {},
  });
  return { root, open };
}

describe("a worker that opens", () => {
  test("does not take jobs while it cannot list or remove the pods of an earlier process, and takes them once it can", async () => {
    const { root, open } = await start();
    const podman = await fakePodman(path.join(root, "podman"));
    await podman.plantPod("conveyor-pod-earlier", OWNER, ["conveyor-script-earlier"]);
    await mkdir(path.join(root, "runs/earlier"), { recursive: true });

    await podman.failing("pod ps", { code: 2, message: "no listing" });
    await expect(open()).rejects.toThrow("the pods of an earlier process could not be listed");
    await podman.healthy();
    await podman.failing("pod rm", { code: 2, message: "pod is in use" });
    await expect(open()).rejects.toThrow("pod conveyor-pod-earlier could not be removed");
    // The folders of the earlier process are not wiped as if the start had succeeded.
    expect(existsSync(path.join(root, "runs/earlier"))).toBe(true);
    expect(await podman.pods()).toEqual(["conveyor-pod-earlier"]);

    await podman.healthy();
    await open();
    expect(await podman.pods()).toEqual([]);
    expect(await podman.containers()).toEqual([]);
    expect(existsSync(path.join(root, "runs/earlier"))).toBe(false);
  });

  test("on a machine without podman it still opens and calls no engine", async () => {
    const { root, open } = await start();
    const podman = await fakePodman(path.join(root, "podman"));
    process.env.PATH = "";
    await open();
    expect(existsSync(path.join(root, "runs"))).toBe(true);
    expect(await podman.calls()).toEqual([]);
  });
});
