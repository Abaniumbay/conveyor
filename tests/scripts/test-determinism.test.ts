import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

// Static guards: no test may depend on timing, load, luck or repetition. There is no allowlist; the only
// time bound a test may rely on is Bun's per-test hang guard (`--timeout 60000`).

const TESTS = path.join(import.meta.dir, "..");
const SELF = path.join(import.meta.dir, "test-determinism.test.ts");

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "fixtures" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && full !== SELF ? [full] : [];
  }));
  return nested.flat();
}

async function scan(rule: (lines: string[], text: string) => number[]): Promise<string[]> {
  const offenders: string[] = [];
  for (const file of await sourceFiles(TESTS)) {
    const text = await readFile(file, "utf8");
    for (const line of rule(text.split("\n"), text)) offenders.push(`${path.relative(TESTS, file)}:${line}`);
  }
  return offenders;
}

const lineRule = (matches: (line: string, lines: string[], index: number) => boolean) => (lines: string[]): number[] =>
  lines.flatMap((line, index) => (matches(line, lines, index) ? [index + 1] : []));

// ---- AC-1: no wall-clock budget for a prerequisite -------------------------------------------------------------
export function raceAgainstSleep(lines: string[], index: number): boolean {
  if (!/Promise\.race\(/.test(lines[index]!)) return false;
  return lines.slice(index, index + 6).some((line) => /Bun\.sleep\(\s*(?:[\d_]+|\w*[tT]imeout\w*)/.test(line) || /setTimeout\(/.test(line));
}
export function timedOutLoop(line: string, lines: string[] = [line], index = 0): boolean {
  const near = lines.slice(index, index + 6).join("\n");
  return /throw new (?:Error|\w*Error)\([^)]*(Timed out waiting|not met in time|timed out waiting)/i.test(line)
    || (/\battempts? < \d/.test(line) && /Bun\.sleep\(|setTimeout\(/.test(near))
    || (/\bconst deadline = Date\.now\(\) \+ [\d_]+/.test(line))
    || (/= Date\.now\(\) \+ [\d_]+/.test(line) && /Date\.now\(\) [<>]/.test(near))
    || /while \(Date\.now\(\) < /.test(line);
}
const BUDGETS = lineRule((line, lines, index) => raceAgainstSleep(lines, index) || timedOutLoop(line, lines, index));

// ---- AC-2: no fixed pause as evidence --------------------------------------------------------------------------
export function fixedPause(line: string, previous: string): boolean {
  const pause = /\bawait (?:Bun\.sleep\(\s*[\d_]+\s*\)|quiet\(\s*[\d_]+\s*\)|new Promise(?:<[^>]*>)?\(\(?\w*\)? => (?:setTimeout|\{\s*setTimeout)\(\w+, ?[\d_]+\))/.test(line);
  if (!pause) return false;
  const budgetFreeLoop = /\bwhile \(/.test(line) || /\bwhile \(.*\)\s*$/.test(previous) || /\bfor \(;;\)/.test(previous);
  return !budgetFreeLoop;
}
const PAUSES = lineRule((line, lines, index) => fixedPause(line, lines[index - 1] ?? ""));

// ---- AC-3: a sub-second deadline needs a clock the test controls ------------------------------------------------
const SHORT_DEADLINE = [
  /\btimeLimitMs: \d{1,3}\b/, /\binterruptGrace: "\d+ms"/, /\bcontainerProbeTimeoutMs: \d{1,3}\b/, /\bbaseMs: \d+\b/,
  /\binterval: "\d{1,3}ms"/, /\breadiness:.*\btimeout: "[12]s"/, /\bremoveContainer\([^)]*,\s*\d{2,3}\)/, /\bgraceMs: \d{1,3}\b/,
];
const CONTROLLED_CLOCK = /setSystemTime|useFakeTimers|\bnow: |\bschedule: /;
export function shortDeadline(line: string): boolean {
  return SHORT_DEADLINE.some((pattern) => pattern.test(line));
}
const SHORT_DEADLINES = (lines: string[], text: string): number[] =>
  CONTROLLED_CLOCK.test(text) ? [] : lineRule((line) => shortDeadline(line))(lines);

// ---- AC-4: no verdict on elapsed wall-clock time -----------------------------------------------------------------
export function elapsedVerdict(line: string, lines: string[] = [line], index = 0): boolean {
  if (/expect\((?:Date|performance)\.now\(\) - /.test(line)) return true;
  if (/expect\([\w.]*\.ms\)\.toBe(?:Less|Greater)Than/.test(line)) return true;
  const subject = /expect\((\w+)\)\.toBe(?:Less|Greater)Than/.exec(line);
  if (!subject) return false;
  const assigned = new RegExp(`\\b${subject[1]} = (?:Date|performance)\\.now\\(\\) - `);
  return lines.slice(Math.max(0, index - 8), index).some((prior) => assigned.test(prior));
}
const ELAPSED = lineRule((line, lines, index) => elapsedVerdict(line, lines, index));

// ---- AC-5, AC-8.2, AC-33, AC-55 ---------------------------------------------------------------------------------
const RANDOM = lineRule((line) => /Math\.random\(/.test(line) || /\bdelayMs: \d/.test(line));
const AVAILABILITY = /\? describe\.skip : describe|unavailable|bwrapUnavailableReason|Bun\.which|getuid|asRoot|FRAGMENT|REAL_ENGINE|realEngine/i;
const DISABLED = lineRule((line) =>
  /\.only\(|\.todo\(|\bx(?:test|it|describe)\(/.test(line)
  || (/\b(?:test|it|describe)\.skip\b|\.skipIf\(/.test(line) && !AVAILABILITY.test(line)));
const LOAD = lineRule((line, lines, index) =>
  /availableParallelism\(/.test(line) || /Bun\.sleepSync\(/.test(line)
  // A memory-exhaustion program the test hands to the engine (fixed input) is the behaviour under test, not load on this process.
  || (/\bwhile \((?:true|1)\)/.test(line) && !/awk '/.test(line) && !lines.slice(index, index + 8).some((next) => /await|break|return|throw/.test(next))));
const SHARED_TEMP = lineRule((line) =>
  /readdir(?:Sync)?\((?:tmpdir\(\)|["'`]\/(?:tmp|var\/tmp|dev\/shm)["'`])/.test(line)
  || /\b(?:pkill|killall)\b/.test(line)
  || /(?<![.\w])(?:mkdir|mkdirSync|writeFile|writeFileSync|symlink|symlinkSync|unlink|rm|rmSync)\(\s*["'`]\/(?:tmp|var\/tmp|dev\/shm)\//.test(line));

// ---- AC-7: the real boundary stays; each group lists alternatives, one of which must be present ----------------------
const REQUIRED_TOKENS: Record<string, string[][]> = {
  "app/awaiting-source-start.test.ts": [["deliveryWorld("], ["w.service.tick(", "pauseIssue("]],
  "app/script-stage-interruption.test.ts": [["deliveryWorld("], ["w.service.tick(", "pauseIssue("]],
  "cli/db-vacuum.test.ts": [["new Database("], ["BEGIN IMMEDIATE"], ['cli("db", "vacuum"']],
  "isolation/credential-relay-sandbox.test.ts": [["startRunNetwork("], ["network.wrap("], ["bwrapUnavailableReason"]],
  "web/refresh-position.test.ts": [["chromium.launch"]],
  "plugins/claude-code/claude-refresh.test.ts": [["startCredentialRelay("], ["startRefreshEndpoint("]],
  "app/wait-listener.test.ts": [["new GitHubEventListener("]],
  "execution/remote-services.test.ts": [["remoteWorld("]],
  "execution/remote.test.ts": [["remoteWorld("]],
  "control/control.test.ts": [["serveControlSocket(", "running("]],
  "plugins/codex/agent-environment.test.ts": [["runCodex("], ["runCodexCheck("], ["runCodexSteering("]],
};
const SPLIT_FILES = [
  "plugins/claude-code/claude-refresh.test.ts", "plugins/codex/agent-environment.test.ts", "isolation/credential-relay-sandbox.test.ts",
  "isolation/container-launch.test.ts", "web/refresh-position.test.ts",
];
const OLD_TITLES = [
  "shared by the waiters and the next request tries again", "other hosts, the relay's own upstream host and IP literals",
  "Codex producer, check, and steering consume only resolved launch paths", "preserves interruption errors when private-home cleanup fails",
];

async function offendersOf(rule: (lines: string[], text: string) => number[]) {
  return scan(rule);
}

describe("deterministic tests", () => {
  test("AC-1.1 no test waits on a wall-clock budget", async () => expect(await offendersOf(BUDGETS)).toEqual([]));
  test("AC-2.1 no test uses a fixed pause as evidence", async () => expect(await offendersOf(PAUSES)).toEqual([]));
  test("AC-3.1 a short deadline is only used with a clock the test controls", async () => expect(await offendersOf(SHORT_DEADLINES)).toEqual([]));
  test("AC-4.1 no verdict depends on elapsed time", async () => expect(await offendersOf(ELAPSED)).toEqual([]));
  test("AC-5.1 no simulated outcome comes from randomness or a delay", async () => expect(await offendersOf(RANDOM)).toEqual([]));
  test("AC-8.2 no test is switched off", async () => expect(await offendersOf(DISABLED)).toEqual([]));
  test("AC-33.1 no test generates load", async () => expect(await offendersOf(LOAD)).toEqual([]));
  test("AC-55.1 no test touches what another file owns", async () => expect(await offendersOf(SHARED_TEMP)).toEqual([]));

  test("AC-7.1 each affected scenario still runs through its real boundary", async () => {
    const missing: string[] = [];
    for (const [file, groups] of Object.entries(REQUIRED_TOKENS)) {
      const text = await readFile(path.join(TESTS, file), "utf8");
      for (const group of groups) if (!group.some((token) => text.includes(token))) missing.push(`${file}: ${group.join(" or ")}`);
    }
    expect(missing).toEqual([]);
  });

  test("AC-9.1 no time limit was raised", async () => {
    const workflow = parse(await readFile(path.join(TESTS, "..", ".github", "workflows", "check.yml"), "utf8")) as { jobs: Record<string, { "timeout-minutes"?: number }> };
    expect(["check", "podman", "package"].map((job) => workflow.jobs[job]?.["timeout-minutes"])).toEqual([30, 30, 15]);
    const over: string[] = [];
    for (const file of await sourceFiles(TESTS)) {
      const lines = (await readFile(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(/setDefaultTimeout\(\s*([\d_]+)/g)) if (Number(match[1]!.replaceAll("_", "")) > 180_000) over.push(`${path.relative(TESTS, file)}:${index + 1}`);
        // An explicit per-test limit is the last argument of a test() call that closes on this line.
        const limit = /\}, ([\d_]+)\);\s*$/.exec(line);
        if (limit && Number(limit[1]!.replaceAll("_", "")) > 300_000) over.push(`${path.relative(TESTS, file)}:${index + 1}`);
      });
    }
    expect(over).toEqual([]);
  });

  test("AC-10.2 each split scenario exists once and no old combined title or kind loop remains", async () => {
    const duplicated: string[] = [];
    for (const file of SPLIT_FILES) {
      const text = await readFile(path.join(TESTS, file), "utf8");
      const titles = [...text.matchAll(/^\s*(?:test|it)(?:\.\w+)?\(\s*(["'`])((?:\\.|(?!\1).)*)\1/gm)].map((match) => match[2]!);
      for (const title of new Set(titles)) if (titles.filter((other) => other === title).length > 1) duplicated.push(`${file}: ${title}`);
      for (const old of OLD_TITLES) if (text.includes(old)) duplicated.push(`${file}: old title "${old}"`);
      if (/for \(const kind of \["run", "check", "steer"\]\)/.test(text)) duplicated.push(`${file}: a loop over run, check and steer`);
    }
    expect(duplicated).toEqual([]);
  });

  test("AC-1.2 the budget rule recognises its forms and spares a budget-free poll", () => {
    const race = ["await Promise.race([", "  arrived,", "  Bun.sleep(5_000).then(() => { throw new Error('x'); }),", "]);"];
    expect(raceAgainstSleep(race, 0)).toBe(true);
    expect(timedOutLoop("for (let attempt = 0; attempt < 100; attempt++) {", ["for (let attempt = 0; attempt < 100; attempt++) {", "  await Bun.sleep(10);"], 0)).toBe(true);
    expect(timedOutLoop("for (let attempt = 0; attempt < 3; attempt += 1) {", ["for (let attempt = 0; attempt < 3; attempt += 1) {", "  await send();"], 0)).toBe(false);
    for (const line of [
      "const deadline = Date.now() + 4_000;",
      'throw new Error("Timed out waiting for the label write");',
      'throw new Error("not met in time");',
    ]) expect(timedOutLoop(line)).toBe(true);
    for (const line of ["while (!(await condition())) await Bun.sleep(10);", "await arrived;"]) expect(timedOutLoop(line)).toBe(false);
    expect(raceAgainstSleep(["await Promise.race([a, b]);"], 0)).toBe(false);
  });

  test("AC-2.1 the pause rule recognises a fixed pause and spares a budget-free loop", () => {
    for (const line of ["await Bun.sleep(100);", "await quiet(250);", "await new Promise((r) => setTimeout(r, 50));"]) {
      expect(fixedPause(line, "")).toBe(true);
    }
    expect(fixedPause("while (!(await condition())) await Bun.sleep(10);", "")).toBe(false);
    expect(fixedPause("  await Bun.sleep(10);", "while (!(await condition()))")).toBe(false);
    expect(fixedPause("await arrived;", "")).toBe(false);
  });

  test("AC-3.1 the deadline rule recognises sub-second durations", () => {
    for (const line of ["timeLimitMs: 300,", 'interruptGrace: "50ms"', "containerProbeTimeoutMs: 500", "baseMs: 20,", 'interval: "100ms"', 'readiness: { timeout: "2s" }', "removeContainer(engine, name, 300)"]) {
      expect(shortDeadline(line)).toBe(true);
    }
    for (const line of ["timeLimitMs: 30_000", 'interval: "30s"', "const parsed = parse(\"2s\")"]) expect(shortDeadline(line)).toBe(false);
  });

  test("AC-4.2 the elapsed-time rule recognises its forms and spares other arithmetic", () => {
    expect(elapsedVerdict("expect(Date.now() - started).toBeLessThan(2_000);")).toBe(true);
    expect(elapsedVerdict("expect(performance.now() - t).toBeLessThan(500);")).toBe(true);
    expect(elapsedVerdict("expect(result.ms).toBeLessThan(5_000);")).toBe(true);
    const lines = ["const took = Date.now() - began;", "expect(took).toBeGreaterThanOrEqual(2_000);"];
    expect(elapsedVerdict(lines[1]!, lines, 1)).toBe(true);
    expect(elapsedVerdict('expect(argv.indexOf("--init")).toBeLessThan(argv.indexOf("--name"));')).toBe(false);
    expect(elapsedVerdict("const at = new Date(Date.now() + 31 * 60_000);")).toBe(false);
    expect(elapsedVerdict("expect(Date.parse(w.wakeAt(id)!)).toBeLessThanOrEqual(frozenNow);")).toBe(false);
  });
});
