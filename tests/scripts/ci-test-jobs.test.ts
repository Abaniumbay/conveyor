// The Check workflow's test steps: they run every test, once, with the limits unchanged, and a failing test fails the job.
// Nothing here repeats a scenario, loads the machine or retries a step, so a result never depends on timing, load or luck.
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");
type Step = { name?: string; run?: string; uses?: string; if?: string; shell?: string; "continue-on-error"?: boolean | string };
type Job = { "timeout-minutes"?: number; "continue-on-error"?: boolean | string; if?: string; env?: Record<string, string>; steps?: Step[] };

const jobs = async (): Promise<Record<string, Job>> => (parse(await readFile(path.join(root, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;
const testSteps = (job: Job) => (job.steps ?? []).filter((step) => /\bbun test\b/.test(step.run ?? ""));

/** What a `bun test` command was given. */
interface Command {
  /** The words after `bun test`. */
  words: string[];
  /** Words that are neither an option nor an option's value: they select files by path, whatever their form. */
  selections: string[];
  /** The value of each option that was given, by name (`--timeout=1` and `--timeout 1` alike). */
  options: Map<string, string | true>;
}
const VALUED = new Set(["--timeout", "--reporter", "--reporter-outfile", "--coverage-reporter", "--coverage-dir", "--test-name-pattern", "-t", "--rerun-each", "--preload", "--max-concurrency", "--bail", "--only-failures", "--shard", "--config", "-c", "--cwd"]);
const FLAGS_WITHOUT_VALUE = new Set(["--bail"]);

/** The commands of a script: a line (with its continuations joined) that starts a `bun test` and runs to the next shell operator. */
export function commandsOf(script: string): Command[] {
  const joined = script.replace(/\\\n/g, " ");
  return joined.split("\n").flatMap((line) => line.replace(/(^|\s)#.*/, "").match(/\bbun test\b[^&|;\n]*/g) ?? []).map((text) => {
    const words = text.trim().split(/\s+/).slice(2);
    const options = new Map<string, string | true>();
    const selections: string[] = [];
    for (let at = 0; at < words.length; at += 1) {
      const word = words[at]!;
      if (word.startsWith("-")) {
        const [name, inline] = word.split("=", 2) as [string, string | undefined];
        if (inline !== undefined) options.set(name, inline);
        else if (VALUED.has(name) && !FLAGS_WITHOUT_VALUE.has(name) && words[at + 1] !== undefined && !words[at + 1]!.startsWith("-")) { options.set(name, words[at + 1]!); at += 1; }
        else options.set(name, true);
      } else selections.push(word);
    }
    return { words, selections, options };
  });
}

/** The reasons a command does not run the whole tests folder: a path or name filter, an early stop or a changed run set. */
export function narrowing(command: Command): string[] {
  const reasons: string[] = [];
  if (command.selections.length > 0) reasons.push(`selects ${command.selections.join(" ")}`);
  for (const name of ["--bail", "-t", "--test-name-pattern", "--rerun-each", "--only", "--todo", "--shard", "--cwd", "--config", "-c"]) if (command.options.has(name)) reasons.push(`uses ${name}`);
  return reasons;
}

/** What a command does besides naming files: a filter, an early stop or a changed run set. */
export function filtering(command: Command): string[] {
  return narrowing(command).filter((reason) => !reason.startsWith("selects "));
}

/** Whether a script's test lines keep the shell's failure: no recovery clause, no ignored status, no loop, repeat or retry. */
export function hidesFailure(script: string): boolean {
  const joined = script.replace(/\\\n/g, " ");
  // The status of a test command used as a condition or negated is no longer the step's status; a backgrounded one is not waited for.
  const consumed = /\b(?:if|while|until)\s+!?\s*bun test\b/.test(joined) || /(^|[;&|(]\s*|\n\s*)!\s*bun test\b/.test(joined) || /\bbun test\b[^\n;&|]*&\s*(?:$|\n)/.test(joined);
  const recovers = consumed || /\bbun test\b[^\n]*\|\|/.test(joined) || /\|\|\s*(?:true|:|exit 0|echo)/.test(joined) || /set \+e|;\s*exit 0/.test(joined);
  // A pipe hides the test command's status unless the shell keeps the failure of any part of it.
  const piped = /\bbun test\b[^\n|]*\|(?!\|)/.test(joined) && !/pipefail/.test(joined);
  return recovers || piped;
}
export function repeatsTests(script: string): boolean {
  return /\b(for|while|until)\b/.test(script) || /\b(repeat|retry)\b|--rerun-each|\bseq\b|\bxargs\b|\bparallel\b(?! *$)/i.test(script.replace(/--parallel/g, ""));
}

const testFiles = async (): Promise<string[]> => {
  const found: string[] = [];
  for await (const file of new Bun.Glob("tests/**/*.test.ts").scan({ cwd: root })) found.push(file);
  return found.sort();
};
/** The test files a command runs, as `bun test` selects them: none given is every file; a given path selects a file or the folder's files. */
export function filesOf(command: Command, all: string[]): string[] {
  if (command.selections.length === 0) return all;
  return all.filter((file) => command.selections.some((selection) => {
    const wanted = selection.replace(/^\.\//, "").replace(/\/$/, "");
    return file === wanted || file.startsWith(`${wanted}/`);
  }));
}

describe("the test steps of the Check workflow", () => {
  test("AC-8.1: the check job runs the whole tests folder with the same flags", async () => {
    const job = (await jobs()).check!;
    // The whole-tree run; the other test step of this job checks the release tooling in a scratch copy.
    const wholeTree = testSteps(job).filter((one) => /--parallel/.test(one.run ?? ""));
    expect(wholeTree).toHaveLength(1);
    const [step] = wholeTree;
    const commands = commandsOf(step!.run!);
    expect(commands).toHaveLength(1);
    const [command] = commands;
    expect([...command!.options.keys()].sort()).toEqual(["--coverage", "--coverage-reporter", "--parallel", "--reporter", "--reporter-outfile", "--timeout"]);
    expect(command!.options.get("--coverage-reporter")).toBe("lcov");
    expect(command!.options.get("--reporter")).toBe("junit");
    expect(command!.options.get("--reporter-outfile")).toBe("test-results/junit.xml");
    // No path filter, no name filter, no early stop.
    expect(narrowing(command!)).toEqual([]);
  });

  test("AC-6.1: no job of any workflow installs or probes the removed sandbox tool, and its setup action is gone", async () => {
    const removed = new RegExp([["bw", "rap"].join(""), ["bubble", "wrap"].join("")].join("|"), "i");
    const workflows = await readdir(path.join(root, ".github/workflows"));
    expect(workflows.length).toBeGreaterThan(0);
    for (const file of workflows) expect(await readFile(path.join(root, ".github/workflows", file), "utf8"), file).not.toMatch(removed);
    // The setup action no longer exists, and no other action names the tool.
    const actions = existsSync(path.join(root, ".github/actions")) ? await readdir(path.join(root, ".github/actions")) : [];
    for (const action of actions) {
      expect(action, action).not.toMatch(removed);
      expect(await readFile(path.join(root, ".github/actions", action, "action.yml"), "utf8"), action).not.toMatch(removed);
    }
  });

  test("AC-8.1: the podman job runs the real-engine files once each, against a real engine, in one enabled command with the baseline flags", async () => {
    const job = (await jobs()).podman!;
    expect(job.env?.CONVEYOR_REQUIRE_REAL_ENGINE).toBe("podman");
    expect(job["continue-on-error"]).toBeUndefined();
    const steps = testSteps(job);
    expect(steps).toHaveLength(1);
    const [step] = steps;
    // The step is enabled and nothing in it can fail quietly.
    expect(step!.if).toBeUndefined();
    expect(step!["continue-on-error"]).toBeUndefined();
    const commands = commandsOf(step!.run!);
    expect(commands).toHaveLength(1);
    const [command] = commands;
    // The baseline flags: only the time limit. No case filter, no early stop, no report that changes what runs.
    expect([...command!.options.keys()]).toEqual(["--timeout"]);
    expect(command!.options.get("--timeout")).toBe("60000");
    expect(filtering(command!)).toEqual([]);
    expect([...command!.selections].sort()).toEqual([
      "tests/gates/runtime-real.test.ts",
      "tests/isolation/container-network.test.ts",
      "tests/isolation/coordinator-runs-real.test.ts",
      "tests/isolation/memory-capture-real.test.ts",
      "tests/isolation/pod-userns-real.test.ts",
      "tests/isolation/script-git-real.test.ts",
      "tests/support/container-engine.test.ts",
      "tests/tasks/script-container-real.test.ts",
      "tests/worker/out-of-memory-real.test.ts",
      "tests/worker/preflight-network-real.test.ts",
      "tests/worker/preflight-real.test.ts",
    ]);
    expect(new Set(command!.selections).size).toBe(command!.selections.length);
    // The test image provides git, for the Git tests of a script step, and the job checks it runs there.
    const image = (job.steps ?? []).find((one) => one.name === "Provide the test image");
    expect(image?.run).toMatch(/install -m 0755 \/usr\/bin\/git /);
    expect(image?.run).toMatch(/ldd \/usr\/bin\/git/);
    expect(image?.run).toMatch(/podman run --rm --pull never conveyor-test-busybox:local git --version/);
  });

  test("AC-9.1: no job's time budget was raised", async () => {
    const all = await jobs();
    expect([all.check!["timeout-minutes"], all.podman!["timeout-minutes"], all.package!["timeout-minutes"]]).toEqual([30, 30, 15]);
    for (const job of Object.values(all)) for (const step of testSteps(job)) for (const command of commandsOf(step.run!)) expect(command.options.get("--timeout")).toBe("60000");
  });

  test("AC-10.1: in each job a test file is run once and no step repeats, loops or retries a test", async () => {
    const all = await testFiles();
    for (const [name, job] of Object.entries(await jobs())) {
      // The release step runs in a scratch copy with its own prepared state: a run set of its own, in which a file is also run once.
      const sets = new Map<string, string[]>();
      for (const step of testSteps(job)) {
        expect(repeatsTests(step.run!), `${name}: ${step.name}`).toBe(false);
        const set = /scripts\/release\.ts prepare/.test(step.run!) ? `${name} (scratch checkout)` : name;
        const seen = sets.get(set) ?? [];
        for (const command of commandsOf(step.run!)) {
          const files = filesOf(command, all);
          // A selection that matches nothing is a typo that would silently run nothing.
          expect(files.length, `${name}: ${command.words.join(" ")}`).toBeGreaterThan(0);
          seen.push(...files);
        }
        sets.set(set, seen);
      }
      for (const [set, seen] of sets) expect(seen.filter((file, at) => seen.indexOf(file) !== at), set).toEqual([]);
      for (const step of job.steps ?? []) expect(step.uses ?? "").not.toMatch(/retry/i);
    }
  });

  test("AC-11.2: no step that runs the tests can hide a failure", async () => {
    for (const job of Object.values(await jobs())) {
      const steps = job.steps ?? [];
      // A job that runs tests does not let its own failure pass either.
      if (testSteps(job).length > 0) expect(job["continue-on-error"]).toBeUndefined();
      for (const step of testSteps(job)) {
        expect(step["continue-on-error"]).toBeUndefined();
        expect(hidesFailure(step.run!)).toBe(false);
        expect(step.if ?? "").not.toMatch(/failure\(\)|always\(\)|cancelled\(\)/);
        expect(step.uses).toBeUndefined();
      }
      // What follows the tests only uploads: it runs always, and runs no test.
      for (const step of steps.filter((one) => /upload-artifact/.test(one.uses ?? "") && /always\(\)/.test(one.if ?? ""))) expect(step.run).toBeUndefined();
    }
  });

  test("AC-33.1: no step generates load to show a behaviour", async () => {
    for (const job of Object.values(await jobs())) {
      for (const step of job.steps ?? []) {
        expect(step.run ?? "").not.toMatch(/\bstress(-ng)?\b|\byes\s*>|dd if=\/dev\/zero|while :; do :; done|availableParallelism|\bnproc\b[^\n]*\bbun test\b/);
      }
    }
  });

  test("AC-11.1: run as the workflow runs it, a failing test makes the step fail and the report names that test", async () => {
    const [step] = testSteps((await jobs()).check!).filter((one) => /--parallel/.test(one.run ?? ""));
    const folder = await mkdtemp(path.join(tmpdir(), "ci-fail-"));
    try {
      await mkdir(path.join(folder, "test-results"));
      await mkdir(path.join(folder, "bin"));
      await symlink(process.execPath, path.join(folder, "bin", "bun"));
      await writeFile(path.join(folder, "a.test.ts"), `import { expect, test } from "bun:test";\ntest("passes", () => { expect(1).toBe(1); });\n`);
      await writeFile(path.join(folder, "b.test.ts"), `import { expect, test } from "bun:test";\ntest("fails", () => { expect(1).toBe(2); });\n`);
      // The step's own script, as GitHub runs it by default (`bash -e`), in a folder that holds only these two files.
      const run = Bun.spawn(["bash", "-e", "-c", step!.run!], { cwd: folder, env: { ...process.env, PATH: `${path.join(folder, "bin")}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      const [, , code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
      expect(code).not.toBe(0);
      const report = await readFile(path.join(folder, "test-results/junit.xml"), "utf8");
      // The failure belongs to the failing test, and the passing one has none.
      expect(report).toMatch(/<testcase name="fails"[^>]*>\s*<failure/);
      expect(report).not.toMatch(/<testcase name="passes"[^>]*>\s*<failure/);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 60_000);

  test("AC-8.1 AC-9.1 AC-10.1 AC-11.2: the matchers recognise what they guard", () => {
    const narrow = (script: string) => narrowing(commandsOf(script)[0]!);
    expect(narrow("bun test --timeout 60000 --parallel")).toEqual([]);
    expect(narrow("bun test --timeout=60000 --parallel")).toEqual([]);
    for (const script of ["bun test scheduler", "bun test --timeout 60000 tests/app", "bun test --test-name-pattern=foo", "bun test -t foo", "bun test --bail", "bun test --bail=1", "bun test --rerun-each 3"]) {
      expect(narrow(script).length, script).toBeGreaterThan(0);
    }
    expect(commandsOf("bun test --timeout 600000")[0]!.options.get("--timeout")).toBe("600000");
    expect(commandsOf("bun test --timeout=60000")[0]!.options.get("--timeout")).toBe("60000");
    expect(commandsOf("mkdir -p a\nbun test \\\n  --timeout 60000 \\\n  tests/app/a.test.ts")[0]!.selections).toEqual(["tests/app/a.test.ts"]);
    const all = ["tests/app/a.test.ts", "tests/app/b.test.ts", "tests/web/c.test.ts"];
    expect(filesOf(commandsOf("bun test tests/app")[0]!, all)).toEqual(["tests/app/a.test.ts", "tests/app/b.test.ts"]);
    expect(filesOf(commandsOf("bun test")[0]!, all)).toEqual(all);
    expect(filesOf(commandsOf("bun test tests/app/a.test.ts")[0]!, all)).toEqual(["tests/app/a.test.ts"]);
    for (const script of ["if bun test --timeout 60000; then echo ok; fi", "! bun test", "bun test &\nwait", "while ! bun test; do :; done", "bun test --timeout 60000 || echo 'tests failed'", "bun test || true", "set +e\nbun test", "bun test; exit 0", "bun test | tee out.txt"]) expect(hidesFailure(script), script).toBe(true);
    for (const script of ["bun test --timeout 60000 --parallel", "set -o pipefail\nbun test | tee out.txt"]) expect(hidesFailure(script), script).toBe(false);
    for (const script of ["for n in 1 2 3; do bun test; done", "while true\ndo\n  bun test\ndone", "bun test --rerun-each 3", "seq 3 | xargs -I{} bun test"]) expect(repeatsTests(script), script).toBe(true);
    expect(repeatsTests("bun test --timeout 60000 --parallel")).toBe(false);
    // A name or case filter is not a path selection; a path selection is.
    expect(filtering(commandsOf("bun test --timeout 60000 -t one tests/a.test.ts")[0]!)).toEqual(["uses -t"]);
    expect(filtering(commandsOf("bun test --timeout 60000 tests/a.test.ts tests/b.test.ts")[0]!)).toEqual([]);
  });
});
