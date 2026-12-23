import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = path.join(import.meta.dir, "../..");
const read = (file: string) => readFile(path.join(ROOT, file), "utf8");

test("AC-6.1: no file under docs/ and no part of SPEC.md refers to the removed key", async () => {
  const files = (await readdir(path.join(ROOT, "docs"), { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  expect(files.length).toBeGreaterThan(5);
  expect(files.some((file) => file.endsWith("public-surface.txt"))).toBe(true);
  const offenders: string[] = [];
  for (const file of [...files, path.join(ROOT, "SPEC.md")]) {
    if ((await readFile(file)).toString("utf8").includes("localServices")) offenders.push(path.relative(ROOT, file));
  }
  expect(offenders).toEqual([]);
});

test("AC-6.3: the configuration guide and SPEC describe repository services in place of the removed key", async () => {
  const configuration = await read("docs/configuration.md");
  const spec = await read("SPEC.md");
  for (const text of [configuration, spec]) {
    expect(text).toContain("repository `services`");
    expect(text).toContain("each run starts its own, on `127.0.0.1` in its pod");
  }
  expect(configuration).toContain("A configuration that still sets it does not load");
  expect(configuration).toContain("`conveyor config migrate` removes the key");
  const example = configuration.slice(configuration.indexOf("    agentEgress:\n      allowLoopbackMcp: true"));
  expect(example.slice(0, example.indexOf("overrides:"))).toBe("    agentEgress:\n      allowLoopbackMcp: true\n      httpsHosts: [registry.npmjs.org]\n    ");
});

test("AC-6.3: the workers guide lists no services obstacle and says services run per run; the operations guide points to services", async () => {
  const workers = await read("docs/workers.md");
  const obstacles = workers.slice(workers.indexOf("## What cannot run on a worker"), workers.indexOf("A step also fails, before anything starts"));
  expect(obstacles).not.toContain("agentEgress");
  expect(obstacles).not.toMatch(/services?\b.*coordinator reaches/);
  expect(workers).toContain("## Services in the pod");
  const operations = await read("docs/operations.md");
  expect(operations).toContain("Declare the test database as a repository service");
  expect(operations).toContain("Each run starts its\nown database in its pod");
});

test("SPEC and operations guide name the Codex confinement layer for each launch mode", async () => {
  const spec = await readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8");
  const operations = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");

  expect(spec).toContain("Codex confinement layer by launch mode");
  expect(spec).toContain("Conveyor's wrapper is always Codex's only sandbox");
  expect(spec).toContain("network access for Codex and its commands is unrestricted, as for Claude Code");
  expect(spec).not.toContain("never disabled without the wrapper");
  expect(spec).toContain("A `danger-full-access` agent without `agentEgress` is confined by nothing beyond a private `/tmp`");
  expect(operations).toContain("A `danger-full-access` agent without `agentEgress` has only a private `/tmp`");
  expect(operations).toContain("Effective Codex confinement");
  expect(operations).toContain("Conveyor's wrapper is always Codex's only sandbox");
  expect(operations).toContain("network access for Codex and\nits commands is unrestricted, as for Claude Code");
  const architecture = await readFile(path.join(import.meta.dir, "../../docs/architecture.md"), "utf8");
  expect(architecture).toContain("Conveyor's wrapper is Codex's only sandbox in every launch");
});

test("operations guide describes opt-in auto-upgrade and no longer says there is none", async () => {
  const operations = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");

  expect(operations.toLowerCase()).not.toContain("no automatic upgrade");
  expect(operations).toContain("conveyor service auto-upgrade install");
  expect(operations).toContain("conveyor upgrade --latest --if-newer --no-wait");
  expect(operations).toContain("service auto-upgrade uninstall");
  expect(operations).toContain("minor ones included");
  expect(operations).toContain("cannot load your configuration, the switch stops");
});
