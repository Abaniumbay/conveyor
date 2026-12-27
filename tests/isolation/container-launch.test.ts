import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { assertServiceUser, CONTAINER_WORKSPACE, MEMORY_CAPTURE_FILE, MEMORY_CAPTURE_TARGET, containerCgroupFolder, createPod, dockerIdentityProblem, killedForOwnLimit, removeContainer, removeContainerArgv, renderContainerArgv, renderEnvironmentFile, withoutInheritedProxies, type ContainerLaunchSpec } from "../../src/isolation/container-launch";
import { commandOf } from "../support/container-command";
import { ENGINES, fakeEngines, type Engine } from "../support/fake-container-engine";
import { fakePodman } from "../support/fake-podman";
import { packageCacheMount, packageCacheVolumeName } from "../../src/isolation/package-cache";

const base = (engine: "docker" | "podman"): ContainerLaunchSpec => ({
  engine, name: "c1", image: "example.com/app:1", platform: "linux/amd64", environmentFile: "/host/env", workdir: CONTAINER_WORKSPACE,
  mounts: [{ source: "/host/ws", target: CONTAINER_WORKSPACE, readOnly: false }, { source: "/host/job.ts", target: "/conveyor/script/job.ts", readOnly: true }],
  network: { mode: "none" }, environment: { A: "1" }, user: { uid: 1000, gid: 1001 },
  command: ["bun", "run", "/conveyor/script/job.ts"],
});

describe("dockerIdentityProblem", () => {
  test("accepts an identity-mapped daemon, also when another option's value names the marker", () => {
    expect(dockerIdentityProblem('["name=seccomp,profile=builtin"]')).toBeNull();
    expect(dockerIdentityProblem("[]")).toBeNull();
    expect(dockerIdentityProblem('["name=seccomp,profile=/etc/docker/name=rootless.json"]')).toBeNull();
  });

  test("refuses a rootless daemon and one with user-namespace remapping", () => {
    expect(dockerIdentityProblem('["name=seccomp,profile=builtin","name=rootless"]')).toContain("rootless or with user-namespace remapping");
    expect(dockerIdentityProblem('["name=userns"]')).toContain("rootless or with user-namespace remapping");
  });

  test("refuses output it cannot read instead of assuming the mapping", () => {
    for (const output of ["", "null", "not json"]) expect(dockerIdentityProblem(output)).toContain("unknown");
  });
});

describe("killedForOwnLimit", () => {
  test("a kill counts when the container's own limit was reached, and not when the kernel's OOM killer came from elsewhere", () => {
    expect(killedForOwnLimit("low 0\nhigh 0\nmax 12\noom 1\noom_kill 1\n")).toBe(true);
    // A victim of an out-of-memory of the host or of an ancestor cgroup: the container never reached its own limit.
    expect(killedForOwnLimit("low 0\nhigh 0\nmax 0\noom 0\noom_kill 1\n")).toBe(false);
    expect(killedForOwnLimit("low 0\nhigh 0\nmax 3\noom 1\noom_kill 0\n")).toBe(false);
    expect(killedForOwnLimit("")).toBe(false);
  });
});

describe("containerCgroupFolder", () => {
  const id = "ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12";

  test("the folder is the one named for the container, also when the init runs in a folder below it, and not one of another container", () => {
    expect(containerCgroupFolder(`0::/user.slice/user-1000.slice/user@1000.service/user.slice/libpod-${id}.scope/container\n`, id)).toBe(`/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/user.slice/libpod-${id}.scope`);
    expect(containerCgroupFolder(`0::/libpod_parent/libpod-${id}\n`, id)).toBe(`/sys/fs/cgroup/libpod_parent/libpod-${id}`);
    expect(containerCgroupFolder(`0::/user.slice/libpod-${"0".repeat(64)}.scope/container\n`, id)).toBeNull();
  });

  test("a process outside any container, or a line of a control group of the first version only, has none", () => {
    expect(containerCgroupFolder("0::/\n", id)).toBeNull();
    expect(containerCgroupFolder(`4:memory:/libpod-${id}.scope\n`, id)).toBeNull();
    expect(containerCgroupFolder("", id)).toBeNull();
  });
});

describe("renderContainerArgv", () => {
  test("a Podman container writes its init's process id to the file asked for, a Docker container is not given the option", () => {
    expect(renderContainerArgv({ ...base("podman"), pidfile: "/host/c1.pid" }).join(" ")).toContain("--name c1 --pidfile /host/c1.pid");
    expect(renderContainerArgv({ ...base("docker"), pidfile: "/host/c1.pid" })).not.toContain("--pidfile");
    expect(renderContainerArgv(base("podman"))).not.toContain("--pidfile");
  });

  test("a Podman container writes its id to the file asked for, a Docker container is not given the option", () => {
    expect(renderContainerArgv({ ...base("podman"), cidfile: "/host/c1.cid" }).join(" ")).toContain("--name c1 --cidfile /host/c1.cid");
    expect(renderContainerArgv({ ...base("docker"), cidfile: "/host/c1.cid" })).not.toContain("--cidfile");
    expect(renderContainerArgv(base("podman"))).not.toContain("--cidfile");
  });

  for (const engine of ["docker", "podman"] as const) {
    test(`AC-1.6: ${engine}: the specification renders to argv and a sibling's additions to the specification alone appear in it`, () => {
      const plain = renderContainerArgv(base(engine));
      expect(plain.filter((argument) => argument === "example.com/app:1")).toHaveLength(1);
      expect(plain.slice(plain.indexOf("example.com/app:1") + 1)).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
      expect(plain).toContain("--rm");
      expect(plain).toContain("--interactive");

      const spec = base(engine);
      const extended = renderContainerArgv({
        ...spec,
        mounts: [...spec.mounts, { source: "/host/cache", target: "/cache", readOnly: false }],
        environment: { ...spec.environment, EXTRA: "2" },
        network: { mode: "named", name: "run-net" },
      });
      expect(extended).toContain("/host/cache:/cache");
      expect(renderEnvironmentFile({ ...spec.environment, EXTRA: "2" })).toBe("A=1\nEXTRA=2\n");
      expect(extended.join(" ")).toContain("--network run-net");
      expect(plain.join(" ")).toContain("--network none");
      for (const entry of ["/host/ws:/workspace", "/host/job.ts:/conveyor/script/job.ts:ro", "--env-file", "/host/env", "--user", "1000:1001"]) {
        expect(plain).toContain(entry);
        expect(extended).toContain(entry);
      }
    });
  }

  test("AC-1.8: a Podman container's command runs through the memory-capture wrapper as separate words, and a Docker container's command line is as it was", () => {
    const tail = (argv: string[]) => argv.slice(argv.indexOf("example.com/app:1") + 1);
    const plainDocker = renderContainerArgv(base("docker"));
    const withFolder = { ...base("podman"), memoryCapture: "/host/capture" };
    const podman = renderContainerArgv(withFolder);
    expect(commandOf("podman", tail(podman))).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
    expect(podman).toContain(`/host/capture:${MEMORY_CAPTURE_TARGET}`);
    expect(tail(podman)[2]).toContain(`'/sys/fs/cgroup/memory.events'`);
    expect(tail(podman)[2]).toContain(`'${MEMORY_CAPTURE_TARGET}/${MEMORY_CAPTURE_FILE}'`);
    // The capture is Podman's: a Docker specification that names a folder renders as it did without one.
    expect(renderContainerArgv({ ...base("docker"), memoryCapture: "/host/capture" })).toEqual(plainDocker);
    expect(tail(plainDocker)).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
    expect(plainDocker.join(" ")).not.toContain("capture");
    // A Podman specification without a folder renders as before.
    expect(tail(renderContainerArgv(base("podman")))).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
    expect(renderContainerArgv(base("podman")).join(" ")).not.toContain("capture");
  });

  test("a container gets the memory and CPUs it may use at most, and no extra swap; without limits it has none", () => {
    for (const engine of ["docker", "podman"] as const) {
      const limited = renderContainerArgv({ ...base(engine), resources: { memory: 1024 ** 3, cpus: 1.5 } }).join(" ");
      expect(limited).toContain("--memory 1073741824b --memory-swap 1073741824b");
      expect(limited).toContain("--cpus 1.5");
      expect(renderContainerArgv({ ...base(engine), resources: {} })).toEqual(renderContainerArgv(base(engine)));
    }
  });

  test("AC-7.1: an OCI runtime is podman's global flag and docker's run flag, never a default", () => {
    const podman = renderContainerArgv({ ...base("podman"), ociRuntime: "runsc" });
    expect(podman.slice(0, 3)).toEqual(["--runtime", "runsc", "run"]);
    const docker = renderContainerArgv({ ...base("docker"), ociRuntime: "runsc" });
    expect(docker.indexOf("--runtime")).toBeGreaterThan(docker.indexOf("run"));
    expect(docker[docker.indexOf("--runtime") + 1]).toBe("runsc");
    for (const engine of ["docker", "podman"] as const) expect(renderContainerArgv(base(engine)).some((argument) => /^--runtime(=|$)/.test(argument))).toBe(false);
  });

  test("AC-1.3: docker: a named volume renders as a writable name:target next to host mounts and changes nothing else", () => {
    for (const engine of ["docker", "podman"] as const) {
      const spec = base(engine);
      const plain = renderContainerArgv(spec);
      const withCache = renderContainerArgv({ ...spec, mounts: [...spec.mounts, packageCacheMount("repo", "/cache/npm")] });
      const name = packageCacheVolumeName("repo");
      expect(withCache).toContain(`${name}:/cache/npm`);
      expect(name.startsWith("/")).toBe(false);
      const at = withCache.indexOf(`${name}:/cache/npm`);
      expect(withCache[at - 1]).toBe("--volume");
      expect([...withCache.slice(0, at - 1), ...withCache.slice(at + 1)]).toEqual(plain);
      expect(withCache.some((argument) => argument === `${name}:/cache/npm:ro`)).toBe(false);
    }
  });

  test("AC-1.3: a volume name or target the engine would split is refused", () => {
    for (const mount of [{ volume: "a:b", target: "/x" }, { volume: "a,b", target: "/x" }, { volume: "cache", target: "/x:y" }, { volume: "cache", target: "/x,y" }]) {
      expect(() => renderContainerArgv({ ...base("docker"), mounts: [mount] })).toThrow(/cannot contain/);
    }
  });

  test("a mount path the engine would split is refused", () => {
    expect(() => renderContainerArgv({ ...base("docker"), mounts: [{ source: "/host/a:b", target: "/x", readOnly: false }] })).toThrow(/cannot contain/);
  });

  test("AC-3.2: the init process is an engine option before the image, with an OCI runtime or a pod too", () => {
    for (const engine of ["docker", "podman"] as const) {
      for (const spec of [base(engine), { ...base(engine), ociRuntime: "crun" }, { ...base(engine), pod: "p1", owner: "w1" }]) {
        const argv = renderContainerArgv(spec);
        expect(argv.filter((argument) => argument === "--init")).toHaveLength(1);
        expect(argv.indexOf("--init")).toBeLessThan(argv.indexOf(spec.image));
      }
    }
  });

  test("AC-3.3: the init flag is not part of the command", () => {
    for (const engine of ["docker", "podman"] as const) {
      const argv = renderContainerArgv(base(engine));
      const command = argv.slice(argv.indexOf("example.com/app:1") + 1);
      expect(command).toEqual(["bun", "run", "/conveyor/script/job.ts"]);
    }
  });

  test("the launch needs the local host-platform image, clears the entrypoint and forbids new privileges", () => {
    for (const engine of ["docker", "podman"] as const) {
      const argv = renderContainerArgv(base(engine));
      expect(argv.join(" ")).toContain("--platform linux/amd64 --pull never");
      expect(argv.join(" ")).toContain("--security-opt no-new-privileges");
      expect(argv[argv.indexOf("--entrypoint") + 1]).toBe("");
      expect(argv.indexOf("--entrypoint")).toBeLessThan(argv.indexOf("example.com/app:1"));
    }
  });

  test("environment values are in the environment file, never in the arguments", () => {
    const argv = renderContainerArgv({ ...base("docker"), environment: { TOKEN: "s3cret-value" } });
    expect(argv.join(" ")).not.toContain("s3cret-value");
    expect(argv.some((argument) => argument === "--env" || argument.startsWith("--env="))).toBe(false);
    expect(renderEnvironmentFile({ TOKEN: "s3cret-value" })).toBe("TOKEN=s3cret-value\n");
    expect(() => renderEnvironmentFile({ TOKEN: "a\nb" })).toThrow(/line break/);
    expect(() => renderEnvironmentFile({ "BAD-NAME": "x" })).toThrow(/name/);
  });

  test("engine-injected proxies are suppressed: podman by flag, docker by empty values that configured ones override", () => {
    expect(renderContainerArgv(base("podman"))).toContain("--http-proxy=false");
    expect(renderContainerArgv(base("docker"))).not.toContain("--http-proxy=false");
    expect(withoutInheritedProxies("docker", { HTTPS_PROXY: "http://proxy.example:1" })).toMatchObject({ HTTPS_PROXY: "http://proxy.example:1", HTTP_PROXY: "", no_proxy: "" });
    expect(withoutInheritedProxies("podman", { A: "1" })).toEqual({ A: "1" });
  });

  test("a root service user is refused", () => {
    expect(() => assertServiceUser({ uid: 0, gid: 0 })).toThrow(/non-root/);
    expect(() => renderContainerArgv({ ...base("docker"), user: { uid: 0, gid: 0 } })).toThrow(/non-root/);
    expect(() => assertServiceUser({ uid: 1000, gid: 0 })).not.toThrow();
  });

  test("removal names the container", () => {
    expect(removeContainerArgv("docker", "c1")).toEqual(["rm", "--force", "c1"]);
    expect(removeContainerArgv("podman", "c1")).toEqual(["rm", "--force", "--time", "0", "c1"]);
  });
});

describe("removeContainer", () => {
  const cleanups: Array<() => Promise<unknown> | unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  const setup = async (engine: Engine, flags: string[] = [], registered = false) => {
    const fake = await fakeEngines(cleanups, { bubblewrap: false });
    for (const flag of flags) await fake.flag(flag);
    if (registered) { await mkdir(path.join(fake.dir, "containers"), { recursive: true }); await writeFile(path.join(fake.dir, "containers", "conveyor-net-aaaa"), ""); }
    const run = async () => { const started = performance.now(); try { await removeContainer(engine, path.join(fake.bin, engine), "conveyor-net-aaaa", { PATH: fake.bin }, 300); return { error: null, ms: performance.now() - started }; } catch (error) { return { error: (error as Error).message, ms: performance.now() - started }; } };
    return { fake, run };
  };

  for (const engine of ENGINES) {
    test(`AC-1.1: ${engine}: a removal that never answers counts as done once the engine says the container is gone`, async () => {
      const { fake, run } = await setup(engine, ["rm-hangs"]);
      const result = await run();
      expect(result.error).toBeNull();
      expect(result.ms).toBeLessThan(5_000);
      const calls = (await fake.calls()).map((call) => call.split(" ")[1]);
      expect(calls.at(-1)).toBe("inspect");
      expect(calls).toContain("rm");
      expect((await fake.calls()).at(-1)).toContain("conveyor-net-aaaa");
    });
  }

  test("AC-1.2: an absence the engine does not confirm is never taken for a removal", async () => {
    const exists = await setup("podman", ["rm-hangs"], true);
    expect((await exists.run()).error).toMatch(/could not be removed: no answer within 300ms/);
    const hangs = await setup("podman", ["rm-hangs", "inspect-hangs"], true);
    const stuck = await hangs.run();
    expect(stuck.error).toMatch(/could not be removed: no answer within 300ms/);
    expect(stuck.ms).toBeLessThan(5_000);
    const refused = await setup("podman", ["rm-hangs", "inspect-fails"]);
    expect((await refused.run()).error).toMatch(/could not be removed: no answer within 300ms/);
  });

  test("AC-1.3: a removal that exits 0 or finds no container is done, one that fails on an existing container is not", async () => {
    const registered = await setup("podman", [], true);
    expect((await registered.run()).error).toBeNull();
    expect(registered.fake.containers()).toEqual([]);
    expect((await (await setup("docker")).run()).error).toBeNull();
    const busy = await setup("podman", ["rm-fails"], true);
    const result = await busy.run();
    expect(result.error).toMatch(/could not be removed: device busy/);
    expect(busy.fake.containers()).toEqual(["conveyor-net-aaaa"]);
  });
});

describe("the user namespace of a Podman launch", () => {
  const networks: ContainerLaunchSpec["network"][] = [{ mode: "none" }, { mode: "container", name: "conveyor-net-a" }, { mode: "named", name: "run-net" }, { mode: "pod" }];
  const variants = (engine: "docker" | "podman", extra: Partial<ContainerLaunchSpec>) => [
    { ...base(engine), ...extra }, { ...base(engine), ...extra, owner: "w1" }, { ...base(engine), ...extra, ociRuntime: "crun" },
    ...networks.map((network) => ({ ...base(engine), ...extra, network })),
  ];

  test("AC-1.1: a container that joins a pod names no user namespace of its own, whatever else the launch has", () => {
    for (const spec of variants("podman", { pod: "p1" })) {
      const argv = renderContainerArgv(spec);
      expect(argv.filter((argument) => argument.startsWith("--userns"))).toEqual([]);
      expect(argv.join(" ")).toContain("--pod p1");
    }
  });

  test("AC-2.1: a container in a pod keeps the service user and the proxy suppression", () => {
    for (const owner of [undefined, "w1"]) {
      const argv = renderContainerArgv({ ...base("podman"), pod: "p1", owner });
      expect(argv[argv.indexOf("--user") + 1]).toBe("1000:1001");
      expect(argv).toContain("--http-proxy=false");
      expect(argv[argv.indexOf("--pod") + 1]).toBe("p1");
    }
  });

  test("AC-3.1: a Podman container without a pod keeps --userns=keep-id once, with the service user and no proxies", () => {
    for (const spec of variants("podman", {})) {
      const argv = renderContainerArgv(spec);
      expect(argv.filter((argument) => argument === "--userns=keep-id")).toHaveLength(1);
      expect(argv.filter((argument) => argument.startsWith("--userns"))).toHaveLength(1);
      expect(argv[argv.indexOf("--user") + 1]).toBe("1000:1001");
      expect(argv).toContain("--http-proxy=false");
      expect(argv).not.toContain("--pod");
    }
  });

  test("AC-4.1: a Docker launch names no user namespace and keeps its user, with and without a pod and an OCI runtime", () => {
    const plain = [
      "run", "--rm", "--interactive", "--init", "--name", "c1", "--user", "1000:1001", "--security-opt", "no-new-privileges",
      "--platform", "linux/amd64", "--pull", "never", "--entrypoint", "", "--network", "none", "--workdir", "/workspace",
      "--volume", "/host/ws:/workspace", "--volume", "/host/job.ts:/conveyor/script/job.ts:ro", "--env-file", "/host/env",
      "example.com/app:1", "bun", "run", "/conveyor/script/job.ts",
    ];
    /** The plain list with `added` right after the container's name, where the launch puts them. */
    const withAfterName = (...added: string[]) => [...plain.slice(0, 6), ...added, ...plain.slice(6)];
    expect(renderContainerArgv(base("docker"))).toEqual(plain);
    expect(renderContainerArgv({ ...base("docker"), pod: "p1" })).toEqual(withAfterName("--pod", "p1"));
    const runtime = renderContainerArgv({ ...base("docker"), ociRuntime: "runc" });
    expect(runtime).toEqual(withAfterName("--runtime", "runc"));
    expect(runtime.indexOf("--runtime")).toBeGreaterThan(runtime.indexOf("run"));
    for (const argv of [plain, withAfterName("--pod", "p1"), runtime]) {
      expect(argv.some((argument) => argument.startsWith("--userns"))).toBe(false);
      expect(argv).not.toContain("--http-proxy=false");
    }
  });
});

describe("createPod", () => {
  const cleanups: Array<() => Promise<unknown> | unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
  const setup = async () => {
    const path0 = process.env.PATH;
    const directory = await mkdtemp(path.join(tmpdir(), "pod-"));
    const podman = await fakePodman(directory);
    cleanups.push(() => { process.env.PATH = path0; return rm(directory, { recursive: true, force: true }); });
    return { podman, executable: path.join(directory, "bin", "podman"), env: { PATH: process.env.PATH ?? "" } };
  };

  test("AC-5.2: the pod is created with --userns=keep-id, shared network or not, so no caller has to", async () => {
    const { podman, executable, env } = await setup();
    await createPod(executable, "p1", "w1", env, 5000);
    await createPod(executable, "p2", undefined, env, 5000, true);
    const creates = (await podman.calls()).filter((call) => call[1] === "create");
    expect(creates).toEqual([
      ["pod", "create", "--name", "p1", "--userns=keep-id", "--infra=true", "--label", "conveyor.owner=w1", "--share", "none"],
      ["pod", "create", "--name", "p2", "--userns=keep-id", "--infra=true", "--share", "net", "--network", "none"],
    ]);
  });

  test("AC-5.2: a refused creation still throws the engine's message", async () => {
    const { podman, executable, env } = await setup();
    await podman.failing("pod create", { message: "no way" });
    await expect(createPod(executable, "p1", "w1", env, 5000)).rejects.toThrow("pod p1 could not be created: Error: no way");
  });
});
