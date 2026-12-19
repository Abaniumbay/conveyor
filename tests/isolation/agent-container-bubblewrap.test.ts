import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { defaultRunVariables } from "../../src/isolation/run-environment";
import { claudeLaunch } from "../../src/plugins/claude-code/launch";
import { codexLaunch } from "../../src/plugins/codex/launch";
import { fakeEngines } from "../support/fake-container-engine";
import { installPassThroughBwrap } from "../support/fake-pi";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Fake engines on PATH, so that anything that calls one is seen, and a Bubblewrap that runs the wrapped command directly. */
async function world() {
  const fake = await fakeEngines(cleanups, { bubblewrap: false });
  await installPassThroughBwrap(fake.bin);
  const base = await shortTemporaryDirectory("cv-bwr-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, artifacts, tools, codexHome] = ["ws", "artifacts/run", "tools", "codex-home"].map((name) => path.join(base, name)) as [string, string, string, string];
  await Promise.all([workspace, artifacts, tools, codexHome].map((directory) => mkdir(directory, { recursive: true })));
  return { fake, base, workspace, artifacts, tools, codexHome };
}

describe("an agent run without an effective image keeps the Bubblewrap launch", () => {
  test("AC-2.1: Claude Code and Codex are launched by Bubblewrap and the container engines are never called", async () => {
    const w = await world();
    const bwrap = path.join(w.fake.bin, "bwrap");
    const claude = path.join(w.tools, "claude");
    await writeFile(claude, "#!/bin/sh\n");
    await chmod(claude, 0o755);
    const environment = { ...defaultRunVariables(), HOME: w.codexHome };
    const [home, scratch] = ["home", "scratch"].map((name) => path.join(w.base, name)) as [string, string];
    await Promise.all([home, scratch].map((directory) => mkdir(directory)));
    const filesystem = { command: claude, env: environment, workspace: w.workspace, artifacts: w.artifacts, home, scratch };
    const launched = await claudeLaunch({
      command: claude, environment, artifactsDirectory: w.artifacts, filesystem, buildArguments: () => ["-p"],
      egress: { httpsHosts: [], relay: { upstream: "https://api.example.com", credential: () => "unused" } },
    });
    try {
      expect(launched.argv[0]).toBe(bwrap);
      expect(launched.argv).toContain("--unshare-pid");
      expect(launched.argv).toContain("--die-with-parent");
      expect(launched.network.container).toBeUndefined();
    } finally {
      await launched.network.close();
    }
    const plain = await codexLaunch({ command: claude, environment, artifactsDirectory: w.artifacts, egress: undefined, filesystem, buildArguments: () => ["exec"] });
    expect(plain.argv[0]).toBe(bwrap);
    expect(plain.argv).toContain("--die-with-parent");
    // No engine call of any kind: no inspect, pull or run.
    expect(await w.fake.calls()).toEqual([]);
  });
});
