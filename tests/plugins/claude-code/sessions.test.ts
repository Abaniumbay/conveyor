import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { lendSession, returnSessions } from "../../../src/plugins/claude-code/sessions";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The service's session records and a run's own, each with the files given by their place. */
async function world(service: Record<string, string>, run: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-sessions-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folders = { service: path.join(root, "service"), run: path.join(root, "run") };
  for (const [directory, files] of [[folders.service, service], [folders.run, run]] as const) for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await writeFile(path.join(directory, name), text);
  }
  const read = (side: "service" | "run", name: string) => readFile(path.join(folders[side], name), "utf8").catch(() => null);
  return { root, ...folders, read };
}

describe("the sessions of a run that cannot see the service's own", () => {
  test("it gets the records of the session it resumes, and of no other", async () => {
    const w = await world({ "-workspace/s1.jsonl": "one", "-workspace/s1/subagents/agent-a.jsonl": "sub", "-workspace/s10.jsonl": "ten", "-other/s2.jsonl": "two" });
    await lendSession(w.service, w.run, "s1");
    expect(await w.read("run", "-workspace/s1.jsonl")).toBe("one");
    expect(await w.read("run", "-workspace/s1/subagents/agent-a.jsonl")).toBe("sub");
    expect(await w.read("run", "-workspace/s10.jsonl")).toBeNull();
    expect(await w.read("run", "-other/s2.jsonl")).toBeNull();
  });

  test("a new session gets none", async () => {
    const w = await world({ "-workspace/s1.jsonl": "one" });
    await lendSession(w.service, w.run, undefined);
    expect(existsSync(w.run)).toBe(true);
    expect(await w.read("run", "-workspace/s1.jsonl")).toBeNull();
  });

  test("its own session is taken back, a new one is added, and another one stays as it is", async () => {
    const w = await world({ "-workspace/s1.jsonl": "one", "-workspace/s2.jsonl": "two" }, { "-workspace/s1.jsonl": "one more", "-workspace/s2.jsonl": "forged", "-workspace/s3.jsonl": "three" });
    await returnSessions(w.run, w.service, "s1");
    expect(await w.read("service", "-workspace/s1.jsonl")).toBe("one more");
    expect(await w.read("service", "-workspace/s2.jsonl")).toBe("two");
    expect(await w.read("service", "-workspace/s3.jsonl")).toBe("three");
  });

  test("a link in the run's folder brings nothing back", async () => {
    const w = await world({}, { "-workspace/s1.jsonl": "one" });
    await writeFile(path.join(w.root, "secret"), "secret");
    await symlink(path.join(w.root, "secret"), path.join(w.run, "-workspace/s2.jsonl"));
    await returnSessions(w.run, w.service, "s1");
    expect(await w.read("service", "-workspace/s1.jsonl")).toBe("one");
    expect(await w.read("service", "-workspace/s2.jsonl")).toBeNull();
  });
});
