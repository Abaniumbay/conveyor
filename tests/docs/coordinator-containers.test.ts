import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");
const read = (file: string) => readFile(path.join(root, file), "utf8");

describe("documentation of the runs that start in containers on the coordinator", () => {
  test("AC-9.1: the workers guide names the runs, the engine and image they need, and says nothing falls back", async () => {
    const text = await read("docs/workers.md");
    const start = text.indexOf("Some runs start on the coordinator but in a container");
    expect(start).toBeGreaterThan(0);
    const section = text.slice(start, text.indexOf("\n\n", start));
    for (const phrase of ["Operator and stop-explanation runs", "function gates", "legacy agent stages and verifier checks", "base tests", "settings.containerRuntime", "settings.image", "infrastructure error", "never on the host", "conveyor config check", "conveyor doctor"]) expect(section).toContain(phrase);
    expect(section).toMatch(/nothing falls back to the host/);
    expect(text).not.toContain("and the Operator and stop-explanation runs. None of them needs an image");
  });

  test("AC-9.1: the configuration guide says the base tests and function gates run in a container, never on the host", async () => {
    const text = await read("docs/configuration.md");
    expect(text).toContain("It runs in a container on the coordinator, with the mounts, network and variables of a `script.run` step");
    expect(text).toContain("The runs that start on the coordinator do: the Operator and stop-explanation runs, function gates, legacy agent stages and verifier checks, and the base tests of a change");
    expect(text).toContain("its container removed by name");
  });

  test("AC-7.1: the configuration guide says which folders web.steering.workspace must not contain and that config check and doctor report them", async () => {
    const text = await read("docs/configuration.md");
    const start = text.indexOf("`web.steering.workspace` is the folder the Operator works in");
    expect(start).toBeGreaterThan(0);
    const section = text.slice(start, text.indexOf("\n\n", start));
    for (const phrase of ["web.steering.workspace", "must not contain", "Conveyor home", "state", "artifacts", "home folder", "conveyor config check", "conveyor doctor"]) expect(section).toContain(phrase);
  });

  test("AC-9.1: the operations guide lists the requirement, what doctor reports and the upgrade step", async () => {
    const text = await read("docs/operations.md");
    expect(text).toContain("Docker or Podman, set as `settings.containerRuntime`");
    expect(text).toMatch(/a missing `settings\.containerRuntime` fails the `container runtime` check and the detail names those runs/);
    expect(text).toContain("needs `settings.containerRuntime` in the root settings and an image before you upgrade");
  });

  test("AC-9.1: the task descriptions say the base tests and sandboxed script steps never run on the coordinator's host", async () => {
    const tasks = await read("docs/tasks.md");
    expect(tasks).toContain("change.baseTestsRun");
    expect(await read("SPEC.md")).toContain("**Containers on the coordinator.**");
  });

  test("AC-7.1: the README, the operations guide and the architecture guide name containers as the only isolation", async () => {
    expect(await read("README.md")).toContain("bash, Docker or Podman,");
    const operations = await read("docs/operations.md");
    expect(operations).toContain("every agent run, sandboxed script step and MCP server probe starts in a container of that image");
    expect(operations).toContain("authentication, the container runtime and images, every harness");
    expect(operations).toContain("in a container of the image of the run that uses it (through the root `settings.containerRuntime`");
    expect(operations).toContain("reported as not checked");
    const architecture = await read("docs/architecture.md");
    expect(architecture).toContain("Every harness runs in a container of the run's image with the same mount plan");
    expect(architecture).toContain("a job without a container is a configuration error, and nothing falls back to the host");
    expect(await read("docs/configuration.md")).toContain("Every Codex, Claude Code and pi run gets the same container filesystem plan");
  });
});
