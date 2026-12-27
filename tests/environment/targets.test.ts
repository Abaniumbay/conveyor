import { describe, expect, test } from "bun:test";

import { environmentTargets } from "../../src/environment/targets";
import { load } from "../config/run-access-fixture";

const image = (reference: string) => ({ image: { reference, pull: "missing" } });

describe("the environments a configuration asks to check", () => {
  test("AC-9.1 AC-10.1 the agent environment checks the image its stage resolves and the script environment the repository's, each with its own fingerprint", async () => {
    const config = await load({ root: { containerRuntime: { engine: "podman" } }, repositories: { repo: { settings: image("example.com/tools:1") } }, stages: { implementation: image("example.com/agent:1") } });
    const targets = environmentTargets(config);
    const by = (environment: string) => targets.find((target) => target.environment === environment)!;
    expect(by("script").probe.spec.image.reference).toBe("example.com/tools:1");
    expect(by("agent").probe.spec.image.reference).toBe("example.com/agent:1");
    expect(by("agent").fingerprint).not.toBe(by("script").fingerprint);
  });

  test("AC-2.3 changing only the script image changes the script environment's fingerprint and leaves the agent's", async () => {
    const levels = (script: string) => ({ root: { containerRuntime: { engine: "podman" } }, repositories: { repo: { settings: image(script) } }, stages: { implementation: image("example.com/agent:1") } });
    const [before, after] = [environmentTargets(await load(levels("example.com/tools:1"))), environmentTargets(await load(levels("example.com/tools:2")))];
    const fingerprint = (targets: typeof before, environment: string) => targets.find((target) => target.environment === environment)!.fingerprint;
    expect(fingerprint(after, "script")).not.toBe(fingerprint(before, "script"));
    expect(fingerprint(after, "agent")).toBe(fingerprint(before, "agent"));
  });
});
