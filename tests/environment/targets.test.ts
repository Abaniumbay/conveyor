import { describe, expect, test } from "bun:test";

import { environmentTargets } from "../../src/environment/targets";
import { load } from "../config/run-access-fixture";

const image = (reference: string) => ({ image: { reference, pull: "missing" } });
const root = { containerRuntime: { engine: "podman" } };

describe("the environments a configuration asks to check", () => {
  test("AC-9.1 AC-10.1 each environment takes the image the repository selects for its kind, not a stage's", async () => {
    const config = await load({ root, repositories: { repo: { settings: { ...image("example.com/tools:1"), agentImage: { reference: "example.com/app:1", pull: "missing" } } } }, stages: { implementation: image("example.com/stage:1") } });
    const targets = environmentTargets(config);
    const by = (environment: string) => targets.find((target) => target.environment === environment)!;
    expect(by("script").probe.spec.image.reference).toBe("example.com/tools:1");
    expect(by("agent").probe.spec.image.reference).toBe("example.com/app:1");
  });

  test("AC-9.1 without a repository agent image the agents use the repository's image", async () => {
    const targets = environmentTargets(await load({ root, repositories: { repo: { settings: image("example.com/tools:1") } } }));
    expect(targets.find((target) => target.environment === "agent")!.probe.spec.image.reference).toBe("example.com/tools:1");
  });

  test("AC-2.3 changing only the repository's script image changes the script fingerprint and leaves the agent's", async () => {
    const levels = (reference: string) => ({ root, repositories: { repo: { settings: { ...image(reference), agentImage: { reference: "example.com/app:1", pull: "missing" } } } } });
    const [before, after] = [environmentTargets(await load(levels("example.com/tools:1"))), environmentTargets(await load(levels("example.com/tools:2")))];
    const fingerprint = (targets: typeof before, environment: string) => targets.find((target) => target.environment === environment)!.fingerprint;
    expect(fingerprint(after, "script")).not.toBe(fingerprint(before, "script"));
    expect(fingerprint(after, "agent")).toBe(fingerprint(before, "agent"));
  });

  test("AC-11.1 agents of one harness that differ in workspace access each get a probe with their own access", async () => {
    const config = await load({
      root, repositories: { repo: { settings: image("example.com/tools:1") } },
      agents: { reviewer: { extra: { workspaceAccess: "read-only" } }, implementer: { extra: { workspaceAccess: "workspace-write" } } },
      actions: [{ id: "work", task: "agent.run", with: { agents: ["reviewer", "implementer"] } }],
    });
    const agent = environmentTargets(config).find((target) => target.environment === "agent")!;
    expect(agent.probes.map((probe) => probe.spec.writable).sort()).toEqual([false, true]);
    expect(agent.harnesses).toHaveLength(1);
  });

  test("AC-2.3 a setting only the agents use (their workspace access) changes the agent environment's fingerprint and leaves the script's", async () => {
    const levels = (workspaceAccess: string) => ({ root, repositories: { repo: { settings: image("example.com/tools:1") } }, agents: { worker: { extra: { workspaceAccess } } } });
    const [before, after] = [environmentTargets(await load(levels("workspace-write"))), environmentTargets(await load(levels("read-only")))];
    const fingerprint = (targets: typeof before, environment: string) => targets.find((target) => target.environment === environment)!.fingerprint;
    expect(fingerprint(after, "agent")).not.toBe(fingerprint(before, "agent"));
    expect(fingerprint(after, "script")).toBe(fingerprint(before, "script"));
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
