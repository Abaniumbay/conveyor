import { describe, expect, test } from "bun:test";

import { coordinatorContainerErrors, coordinatorRuns } from "../../src/config/coordinator-runs";
import type { ConveyorConfig } from "../../src/config/load";
import { load } from "./run-access-fixture";

const IMAGE = { reference: "example.com/app:1", pull: "missing" };
const RUNTIME = { engine: "podman" };

type Variant = { runtime?: boolean; rootImage?: boolean; repositoryImage?: boolean };

/** The fixture's configuration with a run of each of the six kinds added to its one repository `repo`. */
async function configWith(variant: Variant, kinds: "all" | "native"): Promise<ConveyorConfig> {
  const config = await load({});
  const base = config as unknown as Record<string, any>;
  const repository = base.repositories.repo;
  const native = { id: "n", concurrency: 1, settings: {}, actions: [{ task: "agent.run", with: { agent: "worker" } }], exitGate: [{ task: "change.mergeable" }] };
  const { containerRuntime: _removed, image: _image, ...rest } = base.settings;
  const settings = { ...rest, ...(variant.runtime ? { containerRuntime: RUNTIME } : {}), ...(variant.rootImage ? { image: IMAGE } : {}) };
  const repositories = {
    repo: {
      ...repository,
      settings: {
        ...(repository.settings ?? {}),
        ...(variant.repositoryImage ? { image: IMAGE } : {}),
        ...(kinds === "all" ? { baseTests: { command: "./t.sh", report: "junit.xml" } } : {}),
      },
    },
  };
  const stages = kinds === "native"
    ? [native]
    : [
        { ...native, id: "g", exitGate: [{ id: "g", gate: "criteria.js#perItem" }] },
        { id: "legacy", concurrency: 1, settings: {}, run: { type: "agent", agent: "worker" }, exitCheck: "verify" },
      ];
  return {
    ...base,
    settings,
    repositories,
    pipelines: { repo: { ...base.pipelines.repo, stages } },
    checks: kinds === "all" ? { verify: { verifier: { agent: "worker" } } } : {},
    ...(kinds === "all" ? { web: { steering: { agent: "worker" } } } : {}),
  } as unknown as ConveyorConfig;
}

describe("coordinatorRuns: the runs that start in a container on the coordinator", () => {
  test("AC-6.1: all six kinds are listed, each named", async () => {
    const labels = coordinatorRuns(await configWith({}, "all")).map((run) => run.label);
    expect(labels).toHaveLength(5);
    expect(labels.some((label) => label.includes("Operator and stop-explanation runs") && label.includes("worker"))).toBe(true);
    expect(labels.some((label) => label.includes("function gate g") && label.includes("stage g"))).toBe(true);
    expect(labels.some((label) => label.includes("legacy agent stage legacy"))).toBe(true);
    expect(labels.some((label) => label.includes("legacy verifier check verify"))).toBe(true);
    expect(labels.some((label) => label.includes("settings.baseTests") && label.includes("repository repo"))).toBe(true);
  });

  test("AC-6.1: no runtime is one error per run naming settings.containerRuntime", async () => {
    const errors = coordinatorContainerErrors(await configWith({ rootImage: true }, "all"));
    expect(errors).toHaveLength(5);
    for (const error of errors) expect(error).toContain("settings.containerRuntime");
    expect(errors.join("\n")).toContain("steering agent worker");
  });

  test("AC-6.1: a runtime without an image is one error per run naming settings.image", async () => {
    const errors = coordinatorContainerErrors(await configWith({ runtime: true }, "all"));
    expect(errors).toHaveLength(5);
    for (const error of errors) {
      expect(error).toContain("settings.image");
      expect(error).not.toContain("settings.containerRuntime");
    }
  });

  test("AC-6.1: a repository-level image satisfies every run but the Operator, which belongs to no repository", async () => {
    const errors = coordinatorContainerErrors(await configWith({ runtime: true, repositoryImage: true }, "all"));
    expect(errors).toEqual([expect.stringContaining("Operator and stop-explanation runs")]);
    expect(errors[0]).toContain("settings.image");
  });

  test("AC-6.1: a runtime and a root image leave no error", async () => {
    expect(coordinatorContainerErrors(await configWith({ runtime: true, rootImage: true }, "all"))).toEqual([]);
  });

  test("AC-6.1: a configuration of native agent stages only, with no Operator and no gates, needs nothing", async () => {
    expect(coordinatorContainerErrors(await configWith({}, "native"))).toEqual([]);
  });
});
