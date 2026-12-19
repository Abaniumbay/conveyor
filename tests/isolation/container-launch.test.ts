import { describe, expect, test } from "bun:test";

import { CONTAINER_WORKSPACE, removeContainerArgv, renderContainerArgv, type ContainerLaunchSpec } from "../../src/isolation/container-launch";

const base = (engine: "docker" | "podman"): ContainerLaunchSpec => ({
  engine, name: "c1", image: "example.com/app:1", workdir: CONTAINER_WORKSPACE,
  mounts: [{ source: "/host/ws", target: CONTAINER_WORKSPACE, readOnly: false }, { source: "/host/job.ts", target: "/conveyor/script/job.ts", readOnly: true }],
  network: { mode: "none" }, environment: { A: "1" }, user: { uid: 1000, gid: 1001 },
  command: ["bun", "run", "/conveyor/script/job.ts"],
});

describe("renderContainerArgv", () => {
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
      expect(extended).toContain("EXTRA=2");
      expect(extended.join(" ")).toContain("--network run-net");
      expect(plain.join(" ")).toContain("--network none");
      for (const entry of ["/host/ws:/workspace", "/host/job.ts:/conveyor/script/job.ts:ro", "A=1", "--user", "1000:1001"]) {
        expect(plain).toContain(entry);
        expect(extended).toContain(entry);
      }
    });
  }

  test("AC-7.1: an OCI runtime is podman's global flag and docker's run flag, never a default", () => {
    const podman = renderContainerArgv({ ...base("podman"), ociRuntime: "runsc" });
    expect(podman.slice(0, 3)).toEqual(["--runtime", "runsc", "run"]);
    const docker = renderContainerArgv({ ...base("docker"), ociRuntime: "runsc" });
    expect(docker.indexOf("--runtime")).toBeGreaterThan(docker.indexOf("run"));
    expect(docker[docker.indexOf("--runtime") + 1]).toBe("runsc");
    for (const engine of ["docker", "podman"] as const) expect(renderContainerArgv(base(engine)).some((argument) => /^--runtime(=|$)/.test(argument))).toBe(false);
  });

  test("a mount path the engine would split is refused", () => {
    expect(() => renderContainerArgv({ ...base("docker"), mounts: [{ source: "/host/a:b", target: "/x", readOnly: false }] })).toThrow(/cannot contain/);
  });

  test("removal names the container", () => {
    expect(removeContainerArgv("c1")).toEqual(["rm", "--force", "c1"]);
  });
});
