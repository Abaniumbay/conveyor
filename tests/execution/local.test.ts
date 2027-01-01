import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { rm } from "node:fs/promises";

import { ConfigError } from "../../src/config/errors";
import { ContainerSetupError } from "../../src/isolation/agent-container";
import { localBackend } from "../../src/execution/local";
import type { AgentJob, ScriptJob } from "../../src/execution/types";
import { fakeEngines } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function scratch(): Promise<string> {
  const directory = await shortTemporaryDirectory("cv-local-", { visibleInSandbox: true });
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

describe("the local backend without a container", () => {
  test("AC-3.1: an agent job without a container is refused as a configuration error before anything starts", async () => {
    const fake = await fakeEngines(cleanups);
    const directory = path.join(await scratch(), "run");
    let launched = false;
    const job: AgentJob = {
      filesystem: { command: "sh", env: { PATH: process.env.PATH ?? "" }, workspace: directory, artifacts: directory, home: directory, scratch: directory },
      directory,
      network: { httpsHosts: [], controlPlaneHosts: [] },
      launch: () => { launched = true; return { argv: ["sh"], environment: {} }; },
    };
    const refusal = await localBackend.agent(job).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConfigError);
    expect((refusal as Error).message).toContain("settings.image");
    expect((refusal as Error).message).toContain("settings.containerRuntime");
    expect(launched).toBe(false);
    expect(existsSync(directory)).toBe(false);
    expect(await fake.calls()).toEqual([]);
  });

  test("AC-3.2: a sandboxed script job that is not a container job is refused as a configuration error before anything starts", async () => {
    const fake = await fakeEngines(cleanups);
    const refusal = await localBackend.script({ confinement: "sandbox" } as unknown as ScriptJob).then(() => undefined, (error: unknown) => error);
    expect(refusal).toBeInstanceOf(ConfigError);
    expect((refusal as Error).message).toContain("a sandboxed script has no container to run in");
    expect(await fake.calls()).toEqual([]);
  });

  test("AC-3.3: `sandbox: false` still runs the script on the host, with no container engine involved", async () => {
    const fake = await fakeEngines(cleanups);
    const directory = await scratch();
    const prepared = await localBackend.script({ confinement: "host", command: ["sh", "-c", "echo on-the-host; exit 3"], workingDirectory: directory, environment: { PATH: process.env.PATH ?? "" } });
    const process_ = prepared.start("");
    const [output, exit] = await Promise.all([new Response(process_.stdout).text(), process_.exited]);
    await prepared.close();
    expect(output).toBe("on-the-host\n");
    expect(exit).toBe(3);
    expect(await fake.calls()).toEqual([]);
  });

  test("AC-3.1: the refusal is a configuration error, neither an infrastructure failure nor a container setup failure", async () => {
    const refusal = await localBackend.script({ confinement: "sandbox" } as unknown as ScriptJob).then(() => undefined, (error: unknown) => error);
    expect(refusal).not.toBeInstanceOf(ContainerSetupError);
    expect((refusal as Error).name).toBe("ConfigError");
  });
});
