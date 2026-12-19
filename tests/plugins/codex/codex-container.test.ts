import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { type AgentContainer } from "../../../src/isolation/agent-container";
import { resolveFilesystemPath } from "../../../src/core/paths";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runCodex } from "../../../src/plugins/codex/codex";
import { fakeEngines, IMAGE, mountsOf, valueOf } from "../../support/fake-container-engine";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("a Codex run with an image starts in a container", () => {
  test("AC-1.4: one engine run from the image whose command is Codex, no Bubblewrap, and the result is read as for a Bubblewrap run", async () => {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-cdx-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, tools, codexHome] = ["ws", "artifacts/run", "tools", "codex-home"].map((name) => path.join(base, name)) as [string, string, string, string];
    await Promise.all([workspace, artifacts, tools, codexHome].map((directory) => mkdir(directory, { recursive: true })));
    const codex = path.join(tools, "codex");
    await writeFile(codex, `#!/bin/sh\ntouch "${base}/ran-on-host"\n`);
    await chmod(codex, 0o755);
    // The container writes the result where `-o` says; the fake engine stands in for it.
    await fake.behave(`out=""; previous=""
for argument in "$@"; do [ "$previous" = "-o" ] && out="$argument"; previous="$argument"; done
echo '{"version":1,"outcome":"success","status":"done","summary":"codex in a container","reason":null,"metrics":{},"artifacts":[]}' > "$out"
echo '{"type":"thread.started","thread_id":"t1"}'`);
    const container: AgentContainer = { engine: "podman", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const envelope = await runCodex({
      command: codex, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: true,
      mcp: { command: codex, args: ["mcp"] }, env: { ...defaultRunVariables(), CODEX_HOME: codexHome },
      egress: { httpsHosts: [] }, container,
    });
    expect(envelope.stageResult.summary).toBe("codex in a container");
    expect(envelope.sessionId).toBe("t1");
    const runs = await fake.runs();
    expect(runs).toHaveLength(1);
    const argv = runs[0]!;
    expect(argv[argv.indexOf("--env-file") + 2]).toBe(IMAGE);
    expect(argv[argv.indexOf("--env-file") + 3]).toBe(resolveFilesystemPath(codex));
    expect(valueOf(argv, "--workdir")).toBe("/workspace");
    expect(mountsOf(argv)).toContainEqual({ source: resolveFilesystemPath(workspace), target: "/workspace", readOnly: false });
    // The schema and the result directory are the only parts of the artifacts the container is given besides its own home and scratch.
    expect(mountsOf(argv).some((mount) => mount.target === resolveFilesystemPath(path.join(artifacts, "container-output")) && !mount.readOnly)).toBe(true);
    expect(await fake.bwrap()).toBe("");
  });
});
