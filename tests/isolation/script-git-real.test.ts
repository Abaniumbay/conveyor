// Real-Podman checks that a containerized script step can use Git in its working folder: on a linked worktree (the step's own launch)
// and on a worker's checkout (a step run through a real worker). Skipped, with the reason, unless a rootless Podman and the test image are
// usable here; in the Real Podman job (CONVEYOR_REQUIRE_REAL_ENGINE=podman) an engine, or an image without `git`, fails the file.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { startScriptConfinement } from "../../src/isolation/script-launch";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { git, NOTHING, remoteWorld } from "../support/remote-world";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(120_000);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Each command's exit status and output, on one line, as the step's summary; the output has no quotes or backslashes. */
const COMMANDS = `out=""
run() { o=$("$@" 2>&1); s=$?; out="$out[$*|$s|$(printf %s "$o" | tr '\\n' ';')]"; }
run git rev-parse HEAD
run git ls-files
run git check-ignore ignored.sh
run git diff origin/main...HEAD
printf '{"outcome":"success","summary":"%s"}' "$(printf %s "$out" | tr -d '"\\\\')"`;

/** A reason for the missing Git, or null; where the Podman job requires the engine, an image without Git fails. */
function imageReason(): string | null {
  const reason = unusableReason(REAL_ENGINES[0]);
  if (reason) return reason;
  const probe = Bun.spawnSync(["podman", "run", "--rm", "--pull", "never", TEST_IMAGE, "git", "--version"], { stdout: "ignore", stderr: "pipe" });
  if (probe.exitCode === 0) return null;
  const missing = `the test image ${TEST_IMAGE} has no git: ${probe.stderr.toString().trim()}`;
  if ((process.env.CONVEYOR_REQUIRE_REAL_ENGINE ?? "").split(",").map((name) => name.trim()).includes("podman")) throw new Error(missing);
  return missing;
}

/** The four commands' results by command, from the step's summary. */
function results(summary: string): Map<string, { status: string; output: string }> {
  const found = new Map<string, { status: string; output: string }>();
  for (const [, command, status, output] of summary.matchAll(/\[([^|]*)\|(\d+)\|([^\]]*)\]/g)) found.set(command!, { status: status!, output: output! });
  return found;
}

function expectGit(summary: string, head: string): void {
  const found = results(summary);
  expect([...found.keys()]).toEqual(["git rev-parse HEAD", "git ls-files", "git check-ignore ignored.sh", "git diff origin/main...HEAD"]);
  for (const [command, result] of found) expect(result.status, command).toBe("0");
  expect(found.get("git rev-parse HEAD")!.output).toBe(head);
  expect(found.get("git ls-files")!.output.split(";")).toEqual(expect.arrayContaining([".gitignore", "changed.txt", "kept.txt"]));
  expect(found.get("git check-ignore ignored.sh")!.output).toBe("ignored.sh");
  expect(found.get("git diff origin/main...HEAD")!.output).toContain("changed.txt");
  expect(found.get("git diff origin/main...HEAD")!.output).toContain("+changed");
}

const reason = imageReason();
(reason ? describe.skip : describe)("git in a containerized script step", () => {
  test("AC-3.1: git works in a container step on a linked worktree", async () => {
    const base = await shortTemporaryDirectory("cv-git-", { visibleInSandbox: true });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const repository = path.join(base, "repo");
    const folder = path.join(base, "linked");
    await mkdir(repository);
    git(repository, "init", "-q", "-b", "main");
    await writeFile(path.join(repository, ".gitignore"), "ignored.sh\n");
    await writeFile(path.join(repository, "kept.txt"), "kept\n");
    git(repository, "add", "-A");
    git(repository, "commit", "-qm", "initial");
    git(repository, "update-ref", "refs/remotes/origin/main", git(repository, "rev-parse", "HEAD"));
    git(repository, "worktree", "add", "-q", "-b", "change", folder);
    await writeFile(path.join(folder, "changed.txt"), "changed\n");
    await writeFile(path.join(folder, "ignored.sh"), "ignored\n");
    git(folder, "add", "changed.txt");
    git(folder, "commit", "-qm", "change");
    const script = path.join(base, "job.sh");
    await writeFile(script, `${COMMANDS}\n`);
    const run = path.join(base, "run");
    const launch = await startScriptConfinement({
      confinement: "container", key: "git", folder: (await Bun.$`realpath ${folder}`.text()).trim(), script, interpreter: ["sh"], grants: [], hidden: [],
      user: { uid: process.getuid!(), gid: process.getgid!() },
      directories: { directory: run, network: path.join(base, "net"), home: path.join(run, "home"), scratch: path.join(run, "scratch") },
      egress: undefined, runtime: { engine: "podman" }, image: { reference: TEST_IMAGE, pull: "missing" }, environment: { PATH: "/usr/bin:/bin" },
      cache: undefined, resources: undefined, graceMs: 30_000,
    });
    cleanups.push(() => launch.close());
    const process_ = Bun.spawn(launch.argv, { env: launch.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [stdout, stderr] = await Promise.all([new Response(process_.stdout).text(), new Response(process_.stderr).text(), process_.exited]);
    expect(process_.exitCode, stderr).toBe(0);
    expectGit((JSON.parse(stdout) as { summary: string }).summary, git(folder, "rev-parse", "HEAD"));
  });

  test("AC-4.1: git works in a script step run by a real worker", async () => {
    const w = await remoteWorld(cleanups, { realEngine: true, root: { image: { reference: TEST_IMAGE } } });
    git(w.repository, "update-ref", "refs/remotes/origin/main", git(w.repository, "rev-parse", "main"));
    await writeFile(path.join(w.workspace, "changed.txt"), "changed\n");
    git(w.workspace, "add", "changed.txt");
    git(w.workspace, "commit", "-qm", "change");
    const outcome = await w.run(`cat > /dev/null\n${COMMANDS}`);
    expect(outcome).toMatchObject({ status: "pass", output: { passed: true } });
    expectGit((outcome as unknown as { output: { summary: string } }).output.summary, git(w.workspace, "rev-parse", "HEAD"));
    expect(w.onWorkers()).toHaveLength(1);
    expect(w.startedHere).toEqual([]);
    expect(await w.leftovers()).toEqual(NOTHING);
  });
});
