import { describe, expect, test } from "bun:test";

import { resolveStepImage } from "../../src/config/run-access";
import { load, rejection, type Levels } from "./run-access-fixture";

const AT = { repositoryId: "repo", stageId: "implementation" };
type Step = { sandbox?: boolean; settings?: { image?: { reference: string } } };

const step = (settings?: Record<string, unknown>, extra: Record<string, unknown> = {}) => [
  { task: "script.run", with: { script: "/opt/deploy.ts", recovery: "replay-safe", ...extra, ...(settings ? { settings } : {}) } },
];

async function resolve(levels: Levels, at: { repositoryId?: string; stageId?: string } = AT, repository = "repo", stageId = "implementation") {
  const config = await load(levels, { compile: true });
  const stage = config.pipelines[repository]!.stages.find((candidate) => candidate.id === stageId)! as unknown as { actions: Array<{ with: Step }> };
  return resolveStepImage(config, at, stage.actions[0]!.with);
}

const img = (reference: string, more: Record<string, unknown> = {}) => ({ image: { reference, ...more } });

/** `levels` with `settings` written at one level; `repo` is the repository, `implementation` the stage. */
function at(level: "root" | "repository" | "stage" | "step", settings: Record<string, unknown>, extra: Record<string, unknown> = {}): Levels {
  switch (level) {
    case "root": return { root: settings, actions: step(undefined, extra) };
    case "repository": return { repositories: { repo: { settings } }, actions: step(undefined, extra) };
    case "stage": return { stages: { implementation: settings }, actions: step(undefined, extra) };
    case "step": return { actions: step(settings, extra) };
  }
}
const LEVELS = ["root", "repository", "stage", "step"] as const;
const PATH = { root: "settings.image", repository: "repositories.repo.settings.image", stage: "settings.image", step: "settings.image" };

describe("the effective image of a script step", () => {
  test("AC-1.1: the step's image wins as a whole object", async () => {
    const image = await resolve({
      root: img("root:1", { pull: "always", platform: "linux/amd64" }),
      repositories: { repo: { settings: img("repo:1", { pull: "always", platform: "linux/arm64" }) } },
      stages: { implementation: img("stage:1", { pull: "always", platform: "linux/amd64" }) },
      actions: step(img("step:1")),
    });
    expect(image).toEqual({ reference: "step:1", pull: "missing" });
    expect(image && "platform" in image).toBe(false);
  });

  test("AC-1.2: a step image does not disturb the access unions", async () => {
    const config = await load({
      root: { ...img("root:1"), httpsHosts: ["root.example.com"] },
      actions: step({ ...img("step:1", { pull: "always", platform: "linux/arm64" }), httpsHosts: ["step.example.com"] }),
    }, { compile: true });
    const { resolveStepAccess } = await import("../../src/config/run-access");
    const withStep = (config.pipelines.repo!.stages[0] as unknown as { actions: Array<{ with: Step & { settings: never } }> }).actions[0]!.with;
    expect(resolveStepImage(config, AT, withStep)).toEqual({ reference: "step:1", pull: "always", platform: "linux/arm64" });
    expect(resolveStepAccess(config, AT, withStep.settings).httpsHosts).toEqual(["root.example.com", "step.example.com"]);
  });

  test("AC-2.1: the stage's image wins over repository and root when the step has none", async () => {
    const levels: Levels = {
      root: img("root:1", { platform: "linux/amd64" }),
      repositories: { repo: { settings: img("repo:1", { platform: "linux/arm64", pull: "always" }) } },
      stages: { implementation: img("stage:1") },
    };
    for (const actions of [step({}), step()]) {
      const image = await resolve({ ...levels, actions });
      expect(image).toEqual({ reference: "stage:1", pull: "missing" });
      expect(image && "platform" in image).toBe(false);
    }
  });

  test("AC-2.2: a stage's image reaches only its own stage in its own repository", async () => {
    const levels: Levels = {
      root: img("root:1"),
      repositories: { one: { settings: img("repo:1") }, two: {} },
      stagesOf: { one: { review: img("stage:1") } },
      actions: step(),
    };
    expect(await resolve(levels, { repositoryId: "one", stageId: "review" }, "one", "review")).toEqual({ reference: "stage:1", pull: "missing" });
    expect(await resolve(levels, { repositoryId: "one", stageId: "implementation" }, "one", "implementation")).toEqual({ reference: "repo:1", pull: "missing" });
    expect(await resolve(levels, { repositoryId: "two", stageId: "review" }, "two", "review")).toEqual({ reference: "root:1", pull: "missing" });
  });

  test("AC-3.1: the repository's image wins over the root's as a whole object", async () => {
    const image = await resolve({
      root: img("root:1", { pull: "always", platform: "linux/amd64" }),
      repositories: { repo: { settings: img("repo:1") } },
      actions: step(),
    });
    expect(image).toEqual({ reference: "repo:1", pull: "missing" });
    expect(image && "platform" in image).toBe(false);
  });

  test("AC-3.2: one repository's image is not seen by another", async () => {
    const levels: Levels = { root: img("root:1"), repositories: { one: { settings: img("repo:1") }, two: {} }, actions: step() };
    expect(await resolve(levels, { repositoryId: "one", stageId: "implementation" }, "one")).toEqual({ reference: "repo:1", pull: "missing" });
    expect(await resolve(levels, { repositoryId: "two", stageId: "implementation" }, "two")).toEqual({ reference: "root:1", pull: "missing" });
  });

  test("AC-4.1: a root-only image reaches every repository", async () => {
    const levels: Levels = { root: img("root:1", { pull: "always", platform: "linux/amd64" }), repositories: { one: {}, two: {} }, actions: step() };
    for (const id of ["one", "two"]) {
      expect(await resolve(levels, { repositoryId: id, stageId: "implementation" }, id)).toEqual({ reference: "root:1", pull: "always", platform: "linux/amd64" });
    }
  });

  test("AC-4.2: the root image applies when repository or stage is absent or unknown", async () => {
    const config = await load({ root: img("root:1"), actions: step() }, { compile: true });
    expect(resolveStepImage(config, {}, { settings: {} })).toEqual({ reference: "root:1", pull: "missing" });
    expect(resolveStepImage(config, { repositoryId: "missing", stageId: "nope" }, undefined)).toEqual({ reference: "root:1", pull: "missing" });
  });

  test("AC-5.1: no image anywhere yields undefined and access is unchanged", async () => {
    const config = await load({ root: { httpsHosts: ["root.example.com"] }, actions: step({ httpsHosts: ["step.example.com"] }) }, { compile: true });
    const withStep = (config.pipelines.repo!.stages[0] as unknown as { actions: Array<{ with: Step }> }).actions[0]!.with;
    expect(resolveStepImage(config, AT, withStep)).toBeUndefined();
    expect(resolveStepImage(config, {}, withStep)).toBeUndefined();
    expect(resolveStepImage(config, AT, undefined)).toBeUndefined();
  });

  test("AC-6.1: a sandbox:false step has no image whichever level sets one", async () => {
    for (const level of LEVELS) expect(await resolve(at(level, img("x:1"), { sandbox: false }))).toBeUndefined();
    const all: Levels = {
      root: img("x:1"), repositories: { repo: { settings: img("x:1") } }, stages: { implementation: img("x:1") },
      actions: step(img("x:1"), { sandbox: false }),
    };
    expect(await resolve(all)).toBeUndefined();
  });

  test("AC-6.2: sandbox omitted and sandbox:true both keep the image", async () => {
    for (const extra of [{}, { sandbox: true }]) {
      expect(await resolve({ root: img("root:1"), actions: step(undefined, extra) })).toEqual({ reference: "root:1", pull: "missing" });
    }
  });
});

describe("settings.image validation", () => {
  test("AC-7.1: a pull other than missing/always is rejected at every level", async () => {
    for (const level of LEVELS) {
      for (const pull of ["never", "Always", ""]) {
        const message = await rejection(at(level, img("x:1", { pull })), { compile: true });
        expect(message).toContain("pull");
        expect(message).toContain(PATH[level]);
      }
    }
  });

  test("AC-7.2: both pull values load at every level; pull defaults to missing", async () => {
    for (const level of LEVELS) {
      for (const [pull, expected] of [["always", "always"], ["missing", "missing"], [undefined, "missing"]] as const) {
        const image = await resolve(at(level, img("x:1", pull ? { pull } : {})));
        expect(image).toEqual({ reference: "x:1", pull: expected });
      }
    }
  });

  test("AC-7.3: an unknown key or a missing reference is rejected at every level", async () => {
    for (const level of LEVELS) {
      expect(await rejection(at(level, img("x:1", { extra: true })), { compile: true })).toContain("extra");
      expect(await rejection(at(level, { image: { pull: "always" } }), { compile: true })).toContain("reference");
    }
  });

  test("AC-8.1: a platform other than linux/amd64 or linux/arm64 is rejected at every level", async () => {
    for (const level of LEVELS) {
      for (const platform of ["linux/arm", "windows/amd64", "amd64"]) {
        const message = await rejection(at(level, img("x:1", { platform })), { compile: true });
        expect(message).toContain("platform");
        expect(message).toContain(PATH[level]);
      }
    }
  });

  test("AC-8.2: both platforms load at every level; an absent platform stays absent", async () => {
    for (const level of LEVELS) {
      for (const platform of ["linux/amd64", "linux/arm64"] as const) {
        expect(await resolve(at(level, img("x:1", { platform })))).toEqual({ reference: "x:1", pull: "missing", platform });
      }
      const none = await resolve(at(level, img("x:1")));
      expect(none).toEqual({ reference: "x:1", pull: "missing" });
      expect(none && "platform" in none).toBe(false);
    }
  });
});
