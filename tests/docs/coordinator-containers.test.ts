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
    for (const phrase of ["Operator and stop-explanation runs", "function gates", "legacy agent stages and verifier checks", "base tests", "settings.containerRuntime", "settings.image", "infrastructure error", "never in Bubblewrap", "conveyor config check", "conveyor doctor"]) expect(section).toContain(phrase);
    expect(section).toMatch(/nothing falls back to Bubblewrap or to the host/);
    expect(text).not.toContain("and the Operator and stop-explanation runs. None of them needs an image");
  });

  test("AC-9.1: the configuration guide says the base tests and function gates run in a container, never in Bubblewrap", async () => {
    const text = await read("docs/configuration.md");
    expect(text).toContain("It runs in a container on the coordinator, with the mounts, network and variables of a `script.run` step");
    expect(text).not.toContain("(Bubblewrap, or a container when an image is set), never on the host");
    expect(text).toContain("The runs that start on the coordinator do: the Operator and stop-explanation runs, function gates, legacy agent stages and verifier checks, and the base tests of a change");
    expect(text).toContain("its container removed by name");
  });

  test("AC-9.1: the operations guide lists the requirement, what doctor reports and the upgrade step", async () => {
    const text = await read("docs/operations.md");
    expect(text).toContain("Docker or Podman on the coordinator, set as `settings.containerRuntime`");
    expect(text).toMatch(/a missing `settings\.containerRuntime` fails the `container runtime` check and the detail names those runs/);
    expect(text).toContain("needs `settings.containerRuntime` in the root settings and an image before you upgrade");
  });

  test("AC-9.1: the changelog fragment is breaking and tells operators to set the runtime and an image", async () => {
    const text = await read("changes/1211-containers-on-the-coordinator.md");
    expect(text).toMatch(/^---\nsection: Changed\nbreaking: true\n---/);
    expect(text).toContain("settings.containerRuntime");
    expect(text).toContain("settings.image");
  });

  test("AC-9.1: the task descriptions no longer say the base tests or script steps use Bubblewrap", async () => {
    const tasks = await read("docs/tasks.md");
    const base = tasks.slice(tasks.indexOf("change.baseTestsRun"));
    expect(base.slice(0, 3000)).not.toMatch(/Bubblewrap, or a container/);
    expect(tasks).not.toContain("the script never runs on the coordinator in a container or Bubblewrap");
    expect(await read("SPEC.md")).toContain("**Containers on the coordinator.**");
  });
});
