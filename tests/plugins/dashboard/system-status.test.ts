import { describe, expect, test } from "bun:test";

import { collectSystemStatus } from "../../../src/plugins/dashboard/system-status";

describe("collectSystemStatus", () => {
  test("measures configured artifacts, service temporary, and agent scratch filesystems independently", async () => {
    const status = await collectSystemStatus({
      database: "/database",
      artifacts: "/artifacts",
      temporaryDirectory: "/temporary",
      workspaceScratch: "/workspaces",
      statfs: async (location: string) => {
        if (location === "/workspaces") throw new Error("workspace scratch filesystem is unavailable");
        if (location === "/artifacts") return { blocks: 100, bsize: 1, bavail: 14 } as never;
        return { blocks: 200, bsize: 1, bavail: 100 } as never;
      },
      memory: { totalBytes: 16, freeBytes: 8, processBytes: 2, uptimeSeconds: 60 },
    });

    expect(status.disk).toEqual({ available: true, usedBytes: 100, totalBytes: 200, availableBytes: 100 });
    expect(status.storage.artifacts).toEqual({ available: true, usedBytes: 86, totalBytes: 100, availableBytes: 14 });
    expect(status.storage.temporaryDirectory).toEqual({ available: true, usedBytes: 100, totalBytes: 200, availableBytes: 100 });
    expect(status.storage.workspaceScratch).toEqual({ available: false });
  });

  test("marks same artifact and temporary filesystem so the dashboard can avoid duplicate totals", async () => {
    const status = await collectSystemStatus({
      database: "/database",
      artifacts: "/artifacts",
      temporaryDirectory: "/temporary",
      workspaceScratch: "/workspaces",
      statfs: async (location: string) => location === "/database"
        ? { blocks: 200, bsize: 1, bavail: 100 } as never
        : { blocks: 100, bsize: 1, bavail: 10 } as never,
      stat: async (location: string) => ({ dev: location === "/database" ? 1 : 2 }),
      memory: { totalBytes: 16, freeBytes: 8, processBytes: 2, uptimeSeconds: 60 },
    });

    expect(status.storage.temporaryDirectory.sharesFilesystemWithArtifacts).toBe(true);
    expect(status.storage.workspaceScratch.sharesFilesystemWithArtifacts).toBe(true);
  });

  test("reports the CPU load of the coordinator's machine: an injected reading as it is, the real one as a finite number [AC-3.3]", async () => {
    const options = {
      database: "/database", artifacts: "/artifacts", temporaryDirectory: "/temporary", workspaceScratch: "/workspaces",
      statfs: async () => ({ blocks: 100, bsize: 1, bavail: 50 }) as never,
      memory: { totalBytes: 16, freeBytes: 8, processBytes: 2, uptimeSeconds: 60 },
    };
    expect((await collectSystemStatus({ ...options, cpuLoad: () => 0.37 })).cpuLoad).toBe(0.37);
    const measured = (await collectSystemStatus(options)).cpuLoad;
    expect(Number.isFinite(measured)).toBe(true);
    expect(measured).toBeGreaterThanOrEqual(0);
    expect(await collectSystemStatus({ ...options, cpuLoad: () => Number.NaN })).not.toHaveProperty("cpuLoad");
  });

  test("stamps the status with the coordinator's own time so report ages follow it (#919)", async () => {
    const options = {
      database: "/database", artifacts: "/artifacts", temporaryDirectory: "/temporary", workspaceScratch: "/workspaces",
      statfs: async () => ({ blocks: 100, bsize: 1, bavail: 50 }) as never,
      memory: { totalBytes: 16, freeBytes: 8, processBytes: 2, uptimeSeconds: 60 },
    };
    expect((await collectSystemStatus({ ...options, now: () => "2026-12-22T10:00:00.000Z" })).at).toBe("2026-12-22T10:00:00.000Z");
  });
});
