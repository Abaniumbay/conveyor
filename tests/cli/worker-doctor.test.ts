import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { EXIT } from "../../src/cli/args";
import { machine } from "../../src/cli/commands/worker-doctor";
import { CONTAINER_WORKSPACE, createPod, renderContainerArgv } from "../../src/isolation/container-launch";
import { hostPlatform } from "../../src/isolation/image-preparation";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";
import { joinCoordinator } from "../../src/worker/client";
import { fakePodman } from "../support/fake-podman";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
const original = { machine: { ...machine }, systemd: { ...systemd } };
afterEach(async () => {
  Object.assign(machine, original.machine);
  Object.assign(systemd, original.systemd);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const GIB = 1024 ** 3;
const INFO = { host: { cgroupControllers: ["cpu", "memory", "pids"], memTotal: 4 * GIB, cpus: 4 }, store: { graphRoot: "/images" } };

/** AC-12.1: with Podman missing, too old or broken the pod probe is not tried: no check of it and no pod or container of it. */
async function expectNoPodProbe(w: Awaited<ReturnType<typeof world>>) {
  const { checks } = await w.doctor();
  expect(checks.map(({ name }) => name)).not.toContain("Pod");
  const calls = await w.podmanControl.calls();
  expect(calls.filter((call) => call[0] === "pod" && call[1] === "create")).toEqual([]);
  expect(calls.filter((call) => call[0] === "run" && call.includes("--pod"))).toEqual([]);
}

/** A machine that has everything, and is joined to a coordinator that runs. */
async function world() {
  const home = await shortTemporaryDirectory("conveyor-doctor-", { socketPath: "run/control.sock" });
  const before = process.env.PATH;
  cleanups.push(() => { process.env.PATH = before; return rm(home, { recursive: true, force: true }); });
  // Nothing of the machine the test runs on, which may have a real Podman.
  process.env.PATH = path.join(home, "nothing");
  const podman = path.join(home, "podman");
  const podmanControl = await fakePodman(podman);
  const info = (value: unknown) => writeFile(path.join(podman, "info.json"), JSON.stringify(value));
  await info(INFO);
  const claude = path.join(podman, "bin/claude");
  await writeFile(claude, "#!/bin/sh\necho '2.1.0 (Claude Code)'\n");
  await chmod(claude, 0o755);
  const files: Record<string, string> = {
    "/etc/subuid": "other:100000:65536\npi:165536:65536\n", "/etc/subgid": "1000:165536:65536\n", "/sys/fs/cgroup/cgroup.controllers": "cpuset cpu io memory pids\n",
  };
  const state = { files, user: { name: "pi", uid: 1000, gid: 1000 }, lingering: true, free: { [home]: 20 * GIB, "/images": 20 * GIB } as Record<string, number> };
  machine.user = () => state.user;
  machine.read = async (file) => state.files[file] ?? null;
  const exists = machine.exists;
  machine.exists = async (file) => (file === "/var/lib/systemd/linger/pi" ? state.lingering : exists(file));
  machine.freeBytes = async (folder) => state.free[folder]!;
  systemd.prefix = async () => "/opt/conveyor";
  const coordinator = await workerWorld(cleanups);
  const identity = await joinCoordinator(coordinator.url, coordinator.enroll());
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, "worker.json"), JSON.stringify(identity));
  const doctor = async () => {
    const out: string[] = [];
    const code = await runCli(["worker", "doctor", "--json", "--home", home], { out: (text) => out.push(text), err: (text) => out.push(text), environment: {}, interactive: false });
    return { code, checks: (JSON.parse(out.join("\n")) as { checks: { name: string; status: string; detail: string; fix?: string }[] }).checks };
  };
  /** The checks that are not ok, as "status name: detail → fix". */
  const problems = async () => {
    const { code, checks } = await doctor();
    return { code, problems: checks.filter(({ status }) => status !== "ok").map(({ name, status, detail, fix }) => `${status} ${name}: ${detail} → ${fix}`) };
  };
  return { home, podman, podmanControl, info, claude, state, coordinator, identity, doctor, problems };
}

describe("conveyor worker doctor", () => {
  test("a machine that has everything passes, and a connected worker is not disturbed", async () => {
    const w = await world();
    const worker = w.coordinator.start(w.identity);
    await worker.connected();
    const { code, checks } = await w.doctor();
    expect(checks.filter(({ status }) => status !== "ok")).toEqual([]);
    expect(code).toBe(EXIT.ok);
    expect(checks.map(({ name }) => name)).toEqual(["Account", "Podman", "Init process", "Pod", "User namespaces", "Lingering", "Memory limit", "CPU limit", "Disk space for code", "Disk space for images", "Harnesses", "Upgrades", "Connection", "Clock"]);
    expect(checks.find(({ name }) => name === "Init process")?.status).toBe("ok");
    expect(checks.find(({ name }) => name === "Pod")?.status).toBe("ok");
    expect(await w.podmanControl.containers()).toEqual([]);
    expect(await w.podmanControl.pods()).toEqual([]);
    expect(w.coordinator.presence(w.identity.workerId)).toBe("connected");
    expect(w.coordinator.store.events().read({ limit: 100 }).filter(({ type }) => type === "worker.presenceChanged")).toHaveLength(1);
  });

  /** What is taken away, and what doctor then says. */
  const missing: [string, (w: Awaited<ReturnType<typeof world>>) => unknown, typeof EXIT.ok | typeof EXIT.failure, RegExp[]][] = [
    ["an ordinary account", (w) => { w.state.user = { name: "pi", uid: 0, gid: 0 }; w.state.files["/etc/subgid"] = "pi:1:65536"; }, EXIT.failure, [/^fail Account: .*root.* → run it under an ordinary account$/]],
    ["subordinate ids", (w) => { w.state.files["/etc/subgid"] = "pi:100000:1000\n"; }, EXIT.failure, [/^fail User namespaces: .* in \/etc\/subgid → sudo usermod --add-subuids .* pi && podman system migrate/]],
    ["lingering", (w) => { w.state.lingering = false; }, EXIT.failure, [/^fail Lingering: .* → sudo loginctl enable-linger pi$/]],
    ["the kernel's memory controller", (w) => { w.state.files["/sys/fs/cgroup/cgroup.controllers"] = "cpu pids\n"; return w.info({ ...INFO, host: { ...INFO.host, cgroupControllers: ["cpu"] } }); }, EXIT.ok, [/^warn Memory limit: .*resources\.memory.* → add cgroup_enable=memory .*cmdline\.txt/]],
    ["the delegation of the CPU controller", (w) => w.info({ ...INFO, host: { ...INFO.host, cgroupControllers: ["memory"] } }), EXIT.ok, [/^warn CPU limit: .*resources\.cpus.* → .*Delegate=cpu memory pids/]],
    ["cgroup v2", (w) => { delete w.state.files["/sys/fs/cgroup/cgroup.controllers"]; return w.info({ ...INFO, host: { ...INFO.host, cgroupControllers: null } }); }, EXIT.ok, [/^warn Memory limit: .*unified_cgroup_hierarchy/, /^warn CPU limit: .*unified_cgroup_hierarchy/]],
    ["disk space", (w) => { w.state.free["/images"] = 3 * GIB; }, EXIT.ok, [/^warn Disk space for images: 3\.0 GiB free at \/images → free at least 10\.0 GiB/]],
    ["a harness", (w) => rm(w.claude), EXIT.ok, [/^warn Harnesses: none found.* → install claude or codex/]],
    ["an installed release", () => { systemd.prefix = async () => null; }, EXIT.ok, [/^warn Upgrades: .* → install a release with install\.sh$/]],
    ["an identity", (w) => rm(path.join(w.home, "worker.json")), EXIT.failure, [/^fail Connection: this machine has not joined.* → .*conveyor worker enroll .*conveyor worker join/]],
    ["a coordinator that answers", (w) => w.coordinator.cut(), EXIT.failure, [/^fail Connection: ws:.* → check this machine's network/]],
  ];
  test("AC-12.1: without a working Podman it says so and how to add it", async () => {
    const w = await world();
    await ((w) => rm(path.join(w.podman, "info.json")))(w);
    const found = await w.problems();
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatch(/^fail Podman: 5\.0\.0 does not work .* → run podman info/s);
    expect(found.code).toBe(EXIT.failure);
    await expectNoPodProbe(w);
  });
  test("AC-12.1: without Podman it says so and how to add it", async () => {
    const w = await world();
    await rm(path.join(w.podman, "bin/podman"));
    const found = await w.problems();
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatch(/^fail Podman: not installed → .*apt install podman uidmap/);
    expect(found.code).toBe(EXIT.failure);
    await expectNoPodProbe(w);
  });
  test("without an init binary for Podman it says so and how to add it", async () => {
    const w = await world();
    await (async (w) => { await w.podmanControl.failing("create --init", { code: 125, message: "catatonit not found in $PATH" }); })(w);
    const found = await w.problems();
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatch(/^fail Init process: a container cannot be started with an init process: Error: catatonit not found in \$PATH → install an init binary: sudo apt install catatonit .*init_path in containers\.conf$/);
    expect(found.code).toBe(EXIT.failure);
  });
  test("AC-12.1: a Podman that is too old gets only the upgrade failure, not a second one for the init", async () => {
    const w = await world();
    await writeFile(path.join(w.podman, "version"), "3.4.4");
    await w.podmanControl.failing("create --init", { code: 125, message: "unknown flag: --init" });
    const found = await w.problems();
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatch(/^fail Podman: 3\.4\.4 is too old → install Podman 4 or later$/);
    expect(found.code).toBe(EXIT.failure);
    await expectNoPodProbe(w);
  });
  test("an unavailable temporary folder fails only the init check and the report is finished", async () => {
    const w = await world();
    const before = process.env.TMPDIR;
    cleanups.push(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
    process.env.TMPDIR = path.join(w.home, "no-such-folder");
    const { code, checks } = await w.doctor();
    const failed = checks.filter(({ status }) => status !== "ok");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ name: "Init process", status: "fail", fix: expect.stringContaining("TMPDIR") });
    expect(failed[0]!.detail).toContain("no temporary folder");
    expect(checks.map(({ name }) => name)).toContain("Clock");
    expect(code).toBe(EXIT.failure);
  });
  test("an init probe container that cannot be removed is a failure, not an ok", async () => {
    const w = await world();
    await w.podmanControl.failing("rm --force", { code: 1, message: "storage temporarily busy" });
    const found = await w.problems();
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatch(/^fail Init process: the container of the init probe could not be removed: .*storage temporarily busy → run podman rm --force conveyor-doctor-/);
    expect(found.code).toBe(EXIT.failure);
  });
  test("another failure of the init probe is reported as one that could not be tried, not as a missing init", async () => {
    const w = await world();
    await w.podmanControl.failing("create --init", { code: 126, message: "crun: open executable: Permission denied" });
    const found = await w.problems();
    expect(found.problems).toHaveLength(1);
    expect(found.problems[0]).toMatch(/^fail Init process: a container with an init process could not be tried: .*Permission denied → run podman create --init/);
    expect(found.code).toBe(EXIT.failure);
  });
  test("the init probe is a named container that is removed whatever happened", async () => {
    const w = await world();
    await w.podmanControl.failing("create --init", { code: 125, message: "catatonit not found in $PATH" });
    await w.problems();
    const calls = await w.podmanControl.calls();
    const run = calls.find(([command, ...rest]) => command === "create" && rest.includes("--init"))!;
    const name = run[run.indexOf("--name") + 1]!;
    expect(name).toMatch(/^conveyor-doctor-/);
    expect(calls).toContainEqual(["rm", "--force", "--time", "0", name]);
    expect(await w.podmanControl.containers()).toEqual([]);
  });
  for (const [what, takeAway, code, expected] of missing) {
    test(`without ${what} it says so and how to add it`, async () => {
      const w = await world();
      await takeAway(w);
      const found = await w.problems();
      expect(found.problems).toHaveLength(expected.length);
      expected.forEach((pattern, index) => expect(found.problems[index]).toMatch(pattern));
      expect(found.code).toBe(code);
    });
  }

  test("a clock that is wrong is named with how far", async () => {
    const w = await world();
    const { now } = Date;
    cleanups.push(() => { Date.now = now; });
    Date.now = () => now() - 600_000;
    const { problems } = await w.problems();
    // The coordinator's date has whole seconds and may lag a little.
    expect(problems).toEqual([expect.stringMatching(/^warn Clock: (59|60)\d seconds away .* → sudo timedatectl set-ntp true$/)]);
  });

  describe("on the coordinator's machine", () => {
    const NAMES = ["Account", "Coordinator's home", "Podman", "Init process", "Pod", "User namespaces", "Lingering", "Memory limit", "CPU limit", "Disk space for code", "Disk space for images", "Harnesses", "Upgrades", "Connection", "Clock"];
    /** The unit of a coordinator that runs as `user` with its home in a folder of this test with `mode`. */
    async function coordinator(w: Awaited<ReturnType<typeof world>>, user: string, mode: number | null) {
      const units = path.join(w.home, "units");
      const coordinatorHome = path.join(w.home, "coordinator");
      await mkdir(units, { recursive: true });
      if (mode !== null) { await mkdir(coordinatorHome); await chmod(coordinatorHome, mode); }
      cleanups.push(() => chmod(coordinatorHome, 0o755).catch(() => undefined));
      await writeFile(path.join(units, "conveyor.service"), `[Service]\nUser=${user}\nEnvironment=CONVEYOR_HOME=${coordinatorHome}\n`);
      systemd.unitDirectory = units;
      return coordinatorHome;
    }
    const check = (checks: { name: string }[]) => checks.find(({ name }) => name === "Coordinator's home");

    test("fails and names the folder when the account can read the coordinator's home", async () => {
      const w = await world();
      const folder = await coordinator(w, "svc", 0o755);
      const { code, checks } = await w.doctor();
      expect(check(checks)).toMatchObject({ status: "fail", detail: expect.stringContaining(folder), fix: `sudo chmod 700 ${folder}` });
      expect(code).toBe(EXIT.failure);
    });

    test("fails when the account can only traverse the coordinator's home", async () => {
      const w = await world();
      const folder = await coordinator(w, "svc", 0o711);
      const { code, checks } = await w.doctor();
      expect(check(checks)).toMatchObject({ status: "fail", detail: expect.stringContaining(folder) });
      expect(code).toBe(EXIT.failure);
    });

    test.skipIf(process.getuid?.() === 0)("is ok when the account cannot read it", async () => {
      const w = await world();
      await coordinator(w, "svc", 0o000);
      const { code, checks } = await w.doctor();
      expect(check(checks)).toMatchObject({ status: "ok" });
      expect(checks.map(({ name }) => name)).toEqual(NAMES);
      expect(code).toBe(EXIT.ok);
    });

    test("fails for a worker that runs as the coordinator's own account", async () => {
      const w = await world();
      const folder = await coordinator(w, "pi", 0o700);
      const { checks } = await w.doctor();
      expect(check(checks)).toMatchObject({ status: "fail", detail: expect.stringContaining(folder) });
    });

    test("has no such check without a coordinator service", async () => {
      const w = await world();
      systemd.unitDirectory = path.join(w.home, "no-units");
      const { code, checks } = await w.doctor();
      expect(checks.map(({ name }) => name)).toEqual(NAMES.filter((name) => name !== "Coordinator's home"));
      expect(code).toBe(EXIT.ok);
    });

    test("does not fail or call a missing home readable", async () => {
      const w = await world();
      await coordinator(w, "svc", null);
      const { code, checks } = await w.doctor();
      expect(check(checks)).toBeUndefined();
      expect(code).toBe(EXIT.ok);
    });
  });
});

describe("the pod check of conveyor worker doctor", () => {
  type World = Awaited<ReturnType<typeof world>>;
  const podCalls = async (w: World) => (await w.podmanControl.calls()).filter((call) => call.includes("--pod") || (call[0] === "pod" && ["create", "rm"].includes(call[1]!)));
  const nothingLeft = async (w: World) => { expect(await w.podmanControl.pods()).toEqual([]); expect(await w.podmanControl.containers()).toEqual([]); };
  const podCheck = async (w: World) => (await w.doctor()).checks.find(({ name }) => name === "Pod")!;
  const REMOVAL = ["pod", "rm", "--force", "--time", "0"];

  test("AC-12.1 AC-14.1: it creates a pod and runs a container in it with the options a run uses, finds them accepted and removes the pod", async () => {
    const w = await world();
    const { code, checks } = await w.doctor();
    expect(code).toBe(EXIT.ok);
    expect(checks.filter(({ name }) => name === "Pod")).toEqual([{ name: "Pod", status: "ok", detail: "a container can be started in a pod" }]);
    const calls = await podCalls(w);
    const [create, probe, removal] = calls;
    expect(calls).toHaveLength(3);
    expect(create!.slice(0, 2)).toEqual(["pod", "create"]);
    expect(create).toContain("--userns=keep-id");
    const pod = create![create!.indexOf("--name") + 1]!;
    expect(probe![0]).toBe("run");
    expect(probe![probe!.indexOf("--pod") + 1]).toBe(pod);
    expect(probe![probe!.indexOf("--user") + 1]).toBe("1000:1000");
    expect(probe).toContain("--http-proxy=false");
    expect(probe!.some((argument) => argument.startsWith("--userns"))).toBe(false);
    expect(removal).toEqual([...REMOVAL, pod]);
    await nothingLeft(w);
  });

  test("AC-15.1: the arguments the check sent equal what the shared builders produce for the same inputs", async () => {
    const w = await world();
    await w.doctor();
    const [create, probe] = await podCalls(w);
    const pod = create![create!.indexOf("--name") + 1]!;
    const root = probe![probe!.indexOf("--rootfs") + 1]!;
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const before = (await w.podmanControl.calls()).length;
    await createPod("podman", pod, undefined, environment, 5000);
    expect((await w.podmanControl.calls())[before]).toEqual(create!);
    const expected = renderContainerArgv({
      engine: "podman", name: probe![probe!.indexOf("--name") + 1]!, pod, image: root, platform: hostPlatform(), workdir: CONTAINER_WORKSPACE, mounts: [],
      network: { mode: "none" }, environment: {}, environmentFile: probe![probe!.indexOf("--env-file") + 1]!, user: { uid: 1000, gid: 1000 }, command: ["/conveyor-probe"],
    });
    expected.splice(expected.indexOf(root), 0, "--rootfs");
    expect(probe).toEqual(expected);
  });

  test("AC-13.1 AC-14.2: a container Podman refuses in the pod fails the check with the engine's error and a fix, and nothing is left", async () => {
    const w = await world();
    await w.podmanControl.failing("run --pod", { code: 125, message: "--userns and --pod cannot be set together" });
    const { code, checks } = await w.doctor();
    expect(code).toBe(EXIT.failure);
    const failed = checks.filter(({ status }) => status !== "ok");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ name: "Pod", status: "fail", detail: expect.stringContaining("a container could not be run in a pod: Error: --userns and --pod cannot be set together") });
    expect(failed[0]!.fix).toMatch(/pod that keeps the service user's ids/);
    expect(failed[0]!.fix).toMatch(/podman pod rm --force --time 0 conveyor-pod-/);
    expect(failed[0]!.fix).not.toMatch(/--rootfs/);
    const calls = await podCalls(w);
    const pod = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    expect(calls.at(-1)).toEqual([...REMOVAL, pod]);
    await nothingLeft(w);
  });

  test("AC-13.2 AC-14.2: a pod Podman refuses to create fails the check with the engine's error and a fix", async () => {
    const w = await world();
    await w.podmanControl.failing("pod create", { code: 125, message: "cannot create pod: some engine message" });
    const { code, checks } = await w.doctor();
    expect(code).toBe(EXIT.failure);
    const failed = checks.filter(({ status }) => status !== "ok");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ name: "Pod", status: "fail", detail: expect.stringContaining("some engine message") });
    expect(failed[0]!.fix).toMatch(/user namespace mapping/);
    expect(failed[0]!.fix).not.toMatch(/--rootfs/);
    // The refused pod is cleaned up by name, and no container was attempted in it.
    const calls = await podCalls(w);
    expect(calls.filter((call) => call[0] === "run")).toEqual([]);
    expect(calls.map((call) => call.slice(0, 2).join(" "))).toEqual(["pod create", "pod rm"]);
    const pod = calls[0]![calls[0]!.indexOf("--name") + 1]!;
    expect(calls.at(-1)).toEqual([...REMOVAL, pod]);
    await nothingLeft(w);
  });

  test("AC-14.2: a pod that cannot be removed is reported with how to remove it, not hidden", async () => {
    const w = await world();
    await w.podmanControl.failing("pod rm", { code: 125, message: "pod is busy" });
    const { code, checks } = await w.doctor();
    expect(code).toBe(EXIT.failure);
    const check = checks.find(({ name }) => name === "Pod")!;
    const calls = await podCalls(w);
    const create = calls[0]!;
    const pod = create[create.indexOf("--name") + 1]!;
    expect(calls.at(-1)).toEqual([...REMOVAL, pod]);
    // The detail names the probe pod and gives the engine's message, not only the fix.
    expect(check).toMatchObject({ status: "fail", detail: expect.stringContaining(`the pod of the probe could not be removed: pod ${pod} could not be removed: `) });
    expect(check.detail).toContain("pod is busy");
    expect(check.fix).toContain(`podman pod rm --force --time 0 ${pod}`);
  });

  test("AC-14.3: a probe that never answers fails the check as timed out, and its pod and the container it made in it are removed", async () => {
    const w = await world();
    machine.engineTimeoutMs = 700;
    await w.podmanControl.failing("run --pod", { hangs: true });
    const { code, checks } = await w.doctor();
    expect(code).toBe(EXIT.failure);
    const check = checks.find(({ name }) => name === "Pod")!;
    expect(check).toMatchObject({ status: "fail", detail: "running a container in a pod timed out after 700ms" });
    expect(check.fix).toMatch(/\S/);
    const calls = await podCalls(w);
    expect(calls.at(-1)!.slice(0, 5)).toEqual(REMOVAL);
    await nothingLeft(w);
  });

  test("AC-12.1: the check is not tried when Podman itself is missing", async () => {
    const w = await world();
    await rm(path.join(w.podman, "bin", "podman"));
    const { checks } = await w.doctor();
    expect(checks.map(({ name }) => name)).not.toContain("Pod");
  });

  test("AC-15.1: the check builds its pod and container with the code a run uses and holds no copy of the options", async () => {
    const source = await readFile(path.join(import.meta.dir, "../../src/cli/commands/worker-doctor.ts"), "utf8");
    expect(source).toMatch(/import \{[^}]*\bcreatePod\b[^}]*\brenderContainerArgv\b[^}]*\} from "..\/..\/isolation\/container-launch"/);
    expect(source).toContain("await createPod(");
    expect(source).toContain("renderContainerArgv(");
    for (const literal of ["--userns", "--http-proxy", "--share", "--security-opt", '"pod", "create"']) expect(source).not.toContain(literal);
  });
});
