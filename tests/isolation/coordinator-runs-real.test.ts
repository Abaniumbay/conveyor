// Real-Podman check of an Operator run, which starts on the coordinator in a container: the harness command runs in the
// container, sees the workspace it is given and nothing else of the host, and leaves no container behind. Skipped, with the
// reason, unless a rootless Podman and the test image are usable here; in the Real Podman job a skipped file fails the job.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import type { AgentContainer } from "../../src/isolation/agent-container";
import { defaultRunVariables } from "../../src/isolation/run-environment";
import { runCodexSteering } from "../../src/plugins/codex/codex-steering";
import { TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(120_000);
const reason = unusableReason("podman");
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

(reason ? describe.skip : describe)("an Operator run in a real podman container", () => {
  test("AC-8.2: the harness command runs in the container with its workspace and nothing else of the host, and no container is left", async () => {
    const base = await shortTemporaryDirectory("cv-op-real-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, tools, codexHome] = ["ws", "artifacts/run", "tools", "codex-home"].map((name) => path.join(base, name)) as [string, string, string, string];
    await Promise.all([workspace, artifacts, tools, codexHome].map((directory) => mkdir(directory, { recursive: true })));
    await writeFile(path.join(workspace, "seen.txt"), "seen");
    await writeFile(path.join(base, "host-secret.txt"), "HOST-SECRET");
    // The "Codex" of the run: a shell script that reports what it can see from inside the container.
    const codex = path.join(tools, "codex");
    await writeFile(codex, `#!/bin/sh
own=$(cat /workspace/seen.txt)
secret=hidden; [ -e "${base}/host-secret.txt" ] && secret=visible
write=denied; touch /workspace/new.txt 2>/dev/null && write=allowed
echo '{"type":"item.completed","item":{"type":"agent_message","text":"in a container: workspace='"$own"' secret='"$secret"' write='"$write"'"}}'
`);
    await chmod(codex, 0o755);
    const container: AgentContainer = { engine: "podman", image: { reference: TEST_IMAGE, pull: "missing" }, graceMs: 30_000, readyTimeoutMs: 60_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const result = await runCodexSteering({
      command: codex, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "read-only", automaticApprovals: false,
      mcp: { command: codex, args: ["mcp"] }, env: { ...defaultRunVariables(), CODEX_HOME: codexHome }, egress: { httpsHosts: [] }, container,
    });
    expect(result.summary).toBe("in a container: workspace=seen secret=hidden write=denied");
    expect(existsSync(path.join(workspace, "new.txt"))).toBe(false);
    const left = Bun.spawnSync(["podman", "ps", "--all", "--format", "{{.Names}}"]).stdout.toString().split("\n").filter((name) => name.startsWith("conveyor-"));
    expect(left).toEqual([]);
  });
});
