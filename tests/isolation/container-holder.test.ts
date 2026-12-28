import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { startHolder, type Holder } from "../../src/isolation/container-holder";
import { createPod, removePod } from "../../src/isolation/container-launch";
import { fakePodman } from "../support/fake-podman";
import { ENGINES, fakeEngines, HOST, IMAGE } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(engine: (typeof ENGINES)[number]) {
  const fake = await fakeEngines(cleanups, { bubblewrap: false });
  const directory = await shortTemporaryDirectory("cv-hold-", { visibleInSandbox: true });
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  await mkdir(directory, { recursive: true });
  const holder: Holder = await startHolder({
    directory, forwards: [],
    engine: { engine, executable: path.join(fake.bin, engine), env: { PATH: fake.bin }, image: IMAGE, platform: HOST, user: { uid: 1000, gid: 1000 }, timeoutMs: 300, readyTimeoutMs: 5_000 },
  });
  cleanups.push(() => holder.close().catch(() => undefined));
  const removals = async () => (await fake.calls()).filter((call) => call.split(" ")[1] === "rm");
  return { fake, holder, removals };
}

describe("startHolder", () => {
  test("AC-3.2: a standalone holder is outside every pod, so a podman holder keeps --userns=keep-id", async () => {
    const { fake } = await start("podman");
    const [run] = (await fake.calls()).filter((call) => call.split(" ")[1] === "run");
    expect(run).toContain("--userns=keep-id");
    expect(run).not.toContain("--pod");
  });

  test("AC-1.3: a holder started in a pod is a member of it: --pod, no network, the service user, no user namespace of its own", async () => {
    const before = process.env.PATH;
    const directory = await shortTemporaryDirectory("cv-hold-pod-", { visibleInSandbox: true });
    cleanups.push(() => { process.env.PATH = before; return rm(directory, { recursive: true, force: true }); });
    const podman = await fakePodman(path.join(directory, "engine"));
    const executable = path.join(directory, "engine", "bin", "podman");
    const env = { PATH: process.env.PATH ?? "" };
    await createPod(executable, "p1", "w1", env, 5_000);
    const network = path.join(directory, "network");
    await mkdir(network, { recursive: true });
    const holder = await startHolder({
      directory: network, forwards: [], pod: "p1",
      engine: { engine: "podman", executable, env, image: IMAGE, platform: HOST, user: { uid: 1000, gid: 1001 }, timeoutMs: 2_000, readyTimeoutMs: 5_000 },
    });
    const [run] = (await podman.calls()).filter((call) => call[0] === "run");
    expect(run!.slice(run!.indexOf("--pod"), run!.indexOf("--pod") + 2)).toEqual(["--pod", "p1"]);
    expect(run!.slice(run!.indexOf("--network"), run!.indexOf("--network") + 2)).toEqual(["--network", "none"]);
    expect(run!.slice(run!.indexOf("--user"), run!.indexOf("--user") + 2)).toEqual(["--user", "1000:1001"]);
    expect(run).toContain("--http-proxy=false");
    expect(run!.some((argument) => argument.startsWith("--userns"))).toBe(false);
    expect(await podman.members("p1")).toEqual([holder.name]);
    await holder.close();
    expect(await podman.containers()).toEqual([]);
    // The pod takes its members with it: closing a holder that is already gone with its pod does not fail.
    const again = await startHolder({
      directory: network, forwards: [], pod: "p1",
      engine: { engine: "podman", executable, env, image: IMAGE, platform: HOST, user: { uid: 1000, gid: 1001 }, timeoutMs: 2_000, readyTimeoutMs: 5_000 },
    });
    await removePod(executable, "p1", env, 5_000);
    expect(await podman.containers()).toEqual([]);
    await again.close();
  });

  test("a client that ignores the stop signal is gone when close returns, also when its container could not be removed", async () => {
    for (const engine of ENGINES) {
      const fake = await fakeEngines(cleanups, { bubblewrap: false });
      const directory = await shortTemporaryDirectory("cv-hold-", { visibleInSandbox: true });
      cleanups.push(() => rm(directory, { recursive: true, force: true }));
      await mkdir(directory, { recursive: true });
      await fake.flag("holder-lingers");
      await fake.flag("rm-fails");
      const holder = await startHolder({
        directory, forwards: [],
        engine: { engine, executable: path.join(fake.bin, engine), env: { PATH: fake.bin }, image: IMAGE, platform: HOST, user: { uid: 1000, gid: 1000 }, timeoutMs: 5_000, readyTimeoutMs: 5_000 },
      });
      const pid = Number(await Bun.file(path.join(fake.dir, "holder-pid")).text());
      cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
      await expect(holder.close()).rejects.toThrow();
      expect(() => process.kill(pid, 0)).toThrow();
    }
  });

  test("AC-1.4: closing a holder whose removal hangs but whose container is gone completes", async () => {
    const { fake, holder } = await start("podman");
    await rm(path.join(fake.dir, "containers", holder.name));
    await fake.flag("rm-hangs");
    await holder.close();
  });

  test("AC-5.1: a failed removal is attempted afresh by the next close, and a finished one is not repeated", async () => {
    const { fake, holder, removals } = await start("podman");
    await fake.flag("rm-fails");
    await expect(holder.close()).rejects.toThrow("could not be removed");
    const before = (await removals()).length;
    await rm(path.join(fake.dir, "rm-fails"));
    await holder.close();
    const after = (await removals()).length;
    expect(after).toBeGreaterThan(before);
    expect((await removals()).at(-1)).toContain(holder.name);
    expect(fake.containers()).not.toContain(holder.name);
    await holder.close();
    expect((await removals()).length).toBe(after);
  });
});
