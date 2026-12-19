import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../../src/core/paths";
import type { AgentContainer } from "../../../src/isolation/agent-container";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runPi } from "../../../src/plugins/pi/pi";
import { fakeEngines, IMAGE, mountsOf, valueOf } from "../../support/fake-container-engine";
import { assistant, installFakePi, piEvents, VALID_RESULT } from "../../support/fake-pi";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("a pi run with an image starts in a container", () => {
  test("AC-1.4: one engine run from the image whose command is pi, no Bubblewrap, and the result is parsed as for a Bubblewrap run", async () => {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-pi-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, service] = ["ws", "artifacts/run", "service-pi"].map((name) => path.join(base, name)) as [string, string, string];
    await Promise.all([workspace, artifacts, service].map((directory) => mkdir(directory, { recursive: true })));
    const pi = await installFakePi(path.join(base, "pi"), `await Bun.write(${JSON.stringify(`${base}/ran-on-host`)}, "x");\n`);
    await writeFile(path.join(fake.dir, "events.jsonl"), piEvents("sess-1", [assistant(JSON.stringify(VALID_RESULT))]));
    await fake.behave(`cat "${fake.dir}/events.jsonl"`);
    const container: AgentContainer = { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const envelope = await runPi({
      command: pi.command, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command: pi.command, args: ["mcp"] }, runner: { type: "pi", command: pi.command, credentialVariables: [] } as never,
      env: { ...defaultRunVariables(), PI_CODING_AGENT_DIR: service },
      egress: { httpsHosts: [], controlPlaneHosts: ["model.example.com"] }, container,
    });
    expect(envelope.stageResult.summary).toBe("Done");
    expect(envelope.sessionId).toBe("sess-1");
    const runs = await fake.runs();
    expect(runs).toHaveLength(1);
    const argv = runs[0]!;
    const image = argv.indexOf(IMAGE);
    expect(argv.slice(image + 1).some((argument) => argument.endsWith("/cli.js"))).toBe(true);
    expect(valueOf(argv, "--workdir")).toBe("/workspace");
    expect(mountsOf(argv)).toContainEqual({ source: resolveFilesystemPath(workspace), target: "/workspace", readOnly: false });
    expect(await fake.bwrap()).toBe("");
  });
});
