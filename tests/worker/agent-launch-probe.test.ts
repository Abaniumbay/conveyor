import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";

import type { AgentJob } from "../../src/execution/types";
import type { AgentSpec } from "../../src/worker/job-protocol";
import { prepareAgentRun } from "../../src/worker/agent-launch";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function launched(argv: string[] | undefined) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "cv-al-")));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  const agent = path.join(directory, "agent");
  await mkdir(home); await mkdir(agent);
  let seen: ReturnType<AgentJob["launch"]> | undefined;
  const backend = {
    agent: async (job: AgentJob) => {
      seen = await job.launch({ command: "/harness", commandEnvironment: { HTTPS_PROXY: "http://127.0.0.1:3128" } });
      return { argv: [], env: {}, close: async () => undefined, start: () => { throw new Error("not started"); } } as never;
    },
  };
  const spec = {
    job: "j", image: { reference: "example.com/app:1", pull: "missing" }, harness: "sh", releaseManifest: null, arguments: [], environment: {}, writable: false,
    home, scratch: path.join(agent, "scratch"), result: null, emptyFolders: [], writableFolders: [], files: [], programs: {}, httpsHosts: ["allowed.example.com"], controlPlaneHosts: [],
    mcpPort: null, relay: null, resources: undefined, services: [], graceMs: 1000,
  } as unknown as AgentSpec;
  await prepareAgentRun({
    spec, backend, owner: "t", signal: new AbortController().signal, harness: "/harness", ...(argv ? { argv } : {}), open: (() => { throw new Error("no route"); }) as never,
    folders: { directory: agent, workspace: directory, objects: directory, roots: { home }, files: [] },
  });
  return await seen!;
}

test("AC-13.1 AC-19.1 a probe started through the agent launch gets the run network's data-plane proxy variables through env, which the run's own control-plane environment cannot replace", async () => {
  const probe = await launched(["/bin/sh", "/workspace/probe.sh"]);
  expect(probe.argv).toEqual(["env", "HTTPS_PROXY=http://127.0.0.1:3128", "/bin/sh", "/workspace/probe.sh"]);
  expect(probe.environment.HTTPS_PROXY).toBeUndefined();
});

test("AC-13.1 the harness of an agent run does not get them in its environment: it carries them in its own command environment", async () => {
  const run = await launched(undefined);
  expect(run.environment.HTTPS_PROXY).toBeUndefined();
});
