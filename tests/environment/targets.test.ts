import { describe, expect, test } from "bun:test";

import { environmentTargets } from "../../src/environment/targets";
import { load } from "../config/run-access-fixture";

const image = (reference: string) => ({ image: { reference, pull: "missing" } });
const root = { containerRuntime: { engine: "podman" } };

describe("the environments a configuration asks to check", () => {
  test("AC-9.1 AC-10.1 both environments resolve the image of the repository's own settings, not a stage's", async () => {
    const config = await load({ root, repositories: { repo: { settings: image("example.com/tools:1") } }, stages: { implementation: image("example.com/stage:1") } });
    const targets = environmentTargets(config);
    const by = (environment: string) => targets.find((target) => target.environment === environment)!;
    expect(by("script").probe.spec.image.reference).toBe("example.com/tools:1");
    expect(by("agent").probe.spec.image.reference).toBe("example.com/tools:1");
  });

  test("AC-2.3 a setting only the agents use (their workspace access) changes the agent environment's fingerprint and leaves the script's", async () => {
    const levels = (workspaceAccess: string) => ({ root, repositories: { repo: { settings: image("example.com/tools:1") } }, agents: { worker: { extra: { workspaceAccess } } } });
    const [before, after] = [environmentTargets(await load(levels("workspace-write"))), environmentTargets(await load(levels("read-only")))];
    const fingerprint = (targets: typeof before, environment: string) => targets.find((target) => target.environment === environment)!.fingerprint;
    expect(fingerprint(after, "agent")).not.toBe(fingerprint(before, "agent"));
    expect(fingerprint(after, "script")).toBe(fingerprint(before, "script"));
  });

  test("AC-2.3 changing the repository's image changes both environments' fingerprints", async () => {
    const levels = (reference: string) => ({ root, repositories: { repo: { settings: image(reference) } } });
    const [before, after] = [environmentTargets(await load(levels("example.com/tools:1"))), environmentTargets(await load(levels("example.com/tools:2")))];
    for (const environment of ["agent", "script"]) expect(after.find((t) => t.environment === environment)!.fingerprint).not.toBe(before.find((t) => t.environment === environment)!.fingerprint);
  });

  test("AC-7 AC-22 AC-27 a stage that names its agents in `agents` gets an agent check, with one probe per harness the list can start", async () => {
    const config = await load({
      root, repositories: { repo: { settings: image("example.com/tools:1") } },
      agents: { first: { harness: "claude" }, second: { harness: "codex" } },
      actions: [{ id: "work", task: "agent.run", with: { agents: ["first", "second"] } }],
    });
    const agent = environmentTargets(config).find((target) => target.environment === "agent")!;
    expect(agent.harnesses).toEqual(["claude-code", "codex"]);
    expect(agent.probes.map((probe) => probe.harness)).toEqual(["claude-code", "codex"]);
    expect(agent.probes.every((probe) => probe.spec.launch === "agent")).toBe(true);
  });

  test("AC-11.1 the agent probe may write the working folder exactly when the agents it stands for may", async () => {
    const levels = (workspaceAccess: string) => ({ root, repositories: { repo: { settings: image("example.com/tools:1") } }, agents: { worker: { extra: { workspaceAccess } } } });
    const writable = async (access: string) => environmentTargets(await load(levels(access))).find((t) => t.environment === "agent")!.probe.spec.writable;
    expect(await writable("workspace-write")).toBe(true);
    expect(await writable("read-only")).toBe(false);
  });
});
