import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

// Static guards: no test may depend on timing, load, luck or repetition. There is no allowlist; the only
// time bound a test may rely on is Bun's per-test hang guard (`--timeout 60000`).

const REPOSITORY = path.join(import.meta.dir, "..", "..");
const TESTS = path.join(REPOSITORY, "tests");
const SELF = path.join(import.meta.dir, "test-determinism.test.ts");
const GUARD_CI = path.join(import.meta.dir, "ci-test-jobs.test.ts");

async function sourceFiles(directory: string, extension: RegExp = /\.tsx?$/): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name === "fixtures" ? [] : sourceFiles(full, extension);
    return extension.test(entry.name) && full !== SELF && full !== GUARD_CI ? [full] : [];
  }));
  return nested.flat();
}

type Rule = (lines: string[], text: string) => number[];

async function scan(rule: Rule, roots: Array<{ directory: string; extension?: RegExp }> = [{ directory: TESTS }]): Promise<string[]> {
  const offenders: string[] = [];
  for (const root of roots) {
    for (const file of await sourceFiles(root.directory, root.extension)) {
      const text = await readFile(file, "utf8");
      for (const line of rule(text.split("\n"), text)) offenders.push(`${path.relative(REPOSITORY, file)}:${line}`);
    }
  }
  return offenders;
}

const isComment = (line: string) => /^\s*(?:\/\/|\*|\/\*)/.test(line);
const lineRule = (matches: (line: string, lines: string[], index: number) => boolean): Rule => (lines) =>
  lines.flatMap((line, index) => (!isComment(line) && matches(line, lines, index) ? [index + 1] : []));

const indentOf = (line: string) => line.length - line.trimStart().length;

// ---- AC-1: no wall-clock budget for a prerequisite -------------------------------------------------------------
/** The text of the call that opens at `lines[index]`'s first `Promise.race(`, to its matching parenthesis, however many lines it spans. */
function raceArguments(lines: string[], index: number): string {
  const text = lines.slice(index, index + 40).join("\n");
  const open = text.indexOf("Promise.race(");
  if (open < 0) return "";
  let depth = 0;
  for (let at = open + "Promise.race".length; at < text.length; at += 1) {
    if (text[at] === "(") depth += 1;
    else if (text[at] === ")" && (depth -= 1) === 0) return text.slice(open, at + 1);
  }
  return text.slice(open);
}
const SLEEPS = /\b(?:Bun\.)?sleep\(|\bsetTimeout\(/;
/**
 * A race against a timer: the timer is written in the race, or is a name the race takes that was bound to one just
 * above (`const timeout = Bun.sleep(5_000)` or `new Promise((r) => setTimeout(r, 5_000))`, on one line or several).
 */
export function raceAgainstSleep(lines: string[], index: number): boolean {
  if (!/Promise\.race\(/.test(lines[index]!)) return false;
  const args = raceArguments(lines, index);
  if (SLEEPS.test(args)) return true;
  const above = lines.slice(Math.max(0, index - 25), index).join("\n");
  for (const name of new Set(args.replace(/Promise\.race\(/, "").match(/\b[A-Za-z_$][\w$]*\b/g) ?? [])) {
    const binding = new RegExp(`\\b(?:const|let|var) ${name.replace(/\$/g, "\\$")}\\b[^;]*?;`, "s").exec(above);
    if (binding && SLEEPS.test(binding[0])) return true;
  }
  return false;
}
function countedLoop(line: string, near: string): boolean {
  return (/\battempts? < \d/.test(line) && /Bun\.sleep\(|setTimeout\(/.test(near))
    // Counted loops with another spelling of the counter.
    || (/\bfor \(let \w+ = (?:0|1); \w+ <=? [\d_]{2,}; (?:\w+\+\+|\+\+\w+|\w+ \+= 1)\) \{\s*$/.test(line) && /\bawait (?:Bun\.)?sleep\(|\bawait new Promise[^\n]*setTimeout\(/.test(near))
    || (/\bwhile \(\w+(?:--| -= 1)? > 0\)|\bwhile \(--?\w+ > 0\)/.test(line) && /Bun\.sleep\(|setTimeout\(|\bsleep\(/.test(near) && /throw|return false|break/.test(near));
}
function clockDeadline(line: string, near: string): boolean {
  return /\bconst deadline = Date\.now\(\) \+ [\d_]+/.test(line)
    // A loop on the time that passed since a start.
    || /\bwhile \((?:Date|performance)\.now\(\) - \w+ [<>]=? [\w_.]+\)/.test(line)
    || (/= Date\.now\(\) \+ [\w_]+/.test(line) && /Date\.now\(\) [<>]/.test(near))
    || /\b(?:const|let) (?:end|deadline|until|limit|stop)\w* = Date\.now\(\) \+ /.test(line)
    || /while \(Date\.now\(\) < /.test(line)
    // A sleep whose length is what is left of a budget, and a timer that gives up on a wait (also inside a generated program).
    || /\b(?:Bun\.)?sleep\([^)]*Date\.now\(\)/.test(line)
    || /\b(?:end|deadline|until|limit)\w* - Date\.now\(\)/.test(line)
    || /\b(?:const|let) \w*[tT]imer\w* = setTimeout\(\s*\w+,\s*[\d_]{4,}\s*\)/.test(line);
}
export function timedOutLoop(line: string, lines: string[] = [line], index = 0): boolean {
  const near = lines.slice(index, index + 6).join("\n");
  return /throw new (?:Error|\w*Error)\([^)]*(?:timed out waiting|not met in time|timed out after|did not [^)]* within \$\{)/i.test(line)
    || countedLoop(line, near)
    || clockDeadline(line, near);
}
const BUDGETS = lineRule((line, lines, index) => raceAgainstSleep(lines, index) || timedOutLoop(line, lines, index));

// ---- AC-2: no fixed pause as evidence --------------------------------------------------------------------------
export function fixedPause(line: string, previous: string): boolean {
  const pause = /\bawait (?:Bun\.sleep\(\s*[\d_]+\s*\)|quiet\(\s*[\d_]+\s*\)|new Promise(?:<[^>]*>)?\(\(?\w*\)? => (?:setTimeout|\{\s*setTimeout)\(\w+, ?[\d_]+\))/.test(line)
    // A browser wait of fixed length, and a pause whose length is worked out.
    || /\bawait \w+(?:\.\w+)*\.waitForTimeout\(/.test(line)
    || /\bawait Bun\.sleep\([^)]*(?:Math\.|[-+*/] ?[\d_]+|[\d_]+ ?[-+*/])[^)]*\)/.test(line);
  if (!pause) return false;
  const budgetFreeLoop = /\bwhile \(/.test(line) || /\bwhile \(.*\)\s*$/.test(previous) || /\bfor \(;;\)/.test(previous);
  return !budgetFreeLoop;
}
const PAUSES = lineRule((line, lines, index) => fixedPause(line, lines[index - 1] ?? ""));

// ---- AC-3: a sub-second deadline needs a clock the test controls, in the case that uses it ------------------------------
const SHORT_DEADLINE = [
  /\btimeLimitMs: \d{1,3}\b/, /\binterruptGrace: "\d+ms"/, /\bcontainerProbeTimeoutMs: \d{1,3}\b/, /\bbaseMs: \d+\b/,
  /\binterval: "\d{1,3}ms"/, /\breadiness:.*\btimeout: "[12]s"/, /\bremoveContainer\([^)]*,\s*\d{2,3}\)/,
  /\breadyTimeoutMs: \d{1,3}\b/, /\bstartupTimeoutSec: 0\.\d+/, /\bstopBudgetMs: \d{1,3}\b/, /\bstopRetryMs: \d{1,3}\b/,
];
// A clock the case controls: the system time or the timers made fake, or a `now`/`schedule` handed in that is not the real clock.
const CONTROLLED_CLOCK = /setSystemTime\(|\buseFakeTimers\(|[oO]nControlledClock\(|\bcontrolClock\(|\bnow: \(\) => (?!(?:Date|performance)\.now\(\))|\bschedule: \(/;
export function shortDeadline(line: string): boolean {
  return SHORT_DEADLINE.some((pattern) => pattern.test(line));
}
const BLOCK_START = /^\s*(?:(?:export )?(?:async )?function\b|(?:const|let) \w+(?::[^=]+)? = (?:async )?(?:\([^)]*\)|\w+)(?::[^=]+)? =>|(?:test|it|describe)(?:\.\w+)*(?:\.each\([^)]*\))?\(|\(.*\)\(\s*["'`]|(?:beforeEach|afterEach|beforeAll|afterAll)\()/;
/** The lines of the innermost test, describe or helper that holds line `index`; the whole file when none does. */
export function regionOf(lines: string[], index: number): string[] {
  const own = indentOf(lines[index]!);
  let floor = own + 1;
  for (let start = index; start >= 0; start -= 1) {
    const line = lines[start]!;
    if (line.trim() === "" || indentOf(line) >= floor || /^\s*[}\])]/.test(line)) continue;
    floor = indentOf(line);
    if (!BLOCK_START.test(line)) continue;
    let end = start + 1;
    while (end < lines.length && !(lines[end]!.trim() !== "" && indentOf(lines[end]!) <= indentOf(line) && end > index)) end += 1;
    return lines.slice(start, end + 1);
  }
  return lines;
}
const SHORT_DEADLINES: Rule = (lines) => lines.flatMap((line, index) =>
  shortDeadline(line) && !regionOf(lines, index).some((member) => CONTROLLED_CLOCK.test(member)) ? [index + 1] : []);

// ---- AC-4: no verdict on elapsed wall-clock time -----------------------------------------------------------------
const ELAPSED_NAME = /(?:\.|\b)(?:ms|elapsed\w*|took|duration\w*|waited|spent)\b/i;
export function elapsedVerdict(line: string, lines: string[] = [line], index = 0): boolean {
  if (/expect\((?:Date|performance)\.now\(\) - /.test(line)) return true;
  // A duration worked out from the clock and handed on (returned, stored in an object or a variable) is a verdict waiting to happen.
  if (/\b(?:elapsed\w*|took|duration\w*|waited|spent|ms)\s*[:=]\s*(?:Date|performance)\.now\(\) - /.test(line)) return true;
  // A live clock read anywhere in the compared value, however deeply nested: `expect(Math.abs(x - (Date.now() + HOUR))).toBeLessThan(10_000)`.
  const compared = /expect\((.*)\)\.toBe(?:Less|Greater)Than/.exec(line);
  // (A moment worked out as an input, `new Date(Date.now() + 1_000)`, is not a measurement.)
  if (compared && /\b(?:Date|performance)\.now\(\)/.test(compared[1]!.replace(/new Date\((?:Date)\.now\(\)[^)]*\)/g, ""))) return true;
  const subject = /expect\(([^)]*)\)\.toBe(?:Less|Greater)Than/.exec(line);
  if (!subject) return false;
  // A duration the code under test returned, checked only to be a measurement that is not negative, is not a verdict on elapsed time.
  if (/^[\w.]+\.durationMs$/.test(subject[1]!) && /\.toBeGreaterThanOrEqual\(0\)/.test(line)) return false;
  if (ELAPSED_NAME.test(subject[1]!)) return true;
  const assigned = new RegExp(`\\b${subject[1]!.replace(/[^\w]/g, "\\$&")} = (?:Date|performance)\\.now\\(\\) - `);
  return lines.slice(Math.max(0, index - 8), index).some((prior) => assigned.test(prior));
}
const ELAPSED = lineRule((line, lines, index) => elapsedVerdict(line, lines, index));

// ---- AC-5, AC-8.2, AC-33, AC-55 ---------------------------------------------------------------------------------
const RANDOM = lineRule((line) => /Math\.random\(/.test(line) || /\bdelayMs: \d/.test(line));
/** The forms in which a test is switched off by what the machine has: a choice between the real and the skipped one, or a skip with a condition. */
export function disabled(line: string): boolean {
  if (/\.only\(|\.todo\(|\bx(?:test|it|describe)\(/.test(line)) return true;
  // A condition on the CI environment, wherever it is used, unless it only makes a missing tool fail.
  if (/\b(?:process\.)?env\.CI\b(?!\s*=[^=])|\benv\["CI"\]/.test(line) && !/\bthrow\b/.test(line)) return true;
  if (/\bCI\b/.test(line) && /\b(?:describe|test|it)\.skip(?:If)?\b/.test(line)) return true;
  if (!/\b(?:describe|test|it)\.skip(?:If)?\b/.test(line)) return false;
  // Allowed: `cond ? describe.skip : describe`, `cond ? describe : describe.skip` and `describe.skipIf(cond)(...)`, where the
  // condition is only a probe of what this machine has (a tool, an engine, the account) and never a literal or the environment.
  const choice = /\?\s*(?:describe|test|it)\.skip\s*:\s*(?:describe|test|it)\b|\?\s*(?:describe|test|it)\s*:\s*(?:describe|test|it)\.skip\b/.test(line);
  const conditional = /\b(?:describe|test|it)\.skipIf\(/.test(line);
  if (!(choice || conditional)) return true;
  const condition = conditional
    ? /\.skipIf\((.*?)\)\s*\(/.exec(line)?.[1] ?? ""
    : /(?:^|[=(,]\s*)\(?([^?]+?)\)?\s*\?\s*(?:describe|test|it)/.exec(line)?.[1] ?? "";
  const probe = /\b(?:bwrapUnavailable\w*|unavailable\w*|unusable\w*|\w*[rR]eason\w*|podman|asRoot|realPi|busybox)\b|Bun\.which\(|process\.getuid\?\.\(\) === 0|existsSync\(\w+\)/.test(condition);
  return !probe || /\bprocess\.env\b|\benv\.|\b(?:true|false)\b/.test(condition) || condition.trim() === "";
}
const DISABLED = lineRule((line) => disabled(line));

/** Load: a busy loop, a loop around a test run, a worker-sized fixture. A loop with an await or an exit in it is not a busy loop. */
function busyLoop(line: string, lines: string[], index: number): boolean {
  const waits = lines.slice(index + 1, index + 8).some((next) => /await|break|return|throw/.test(next));
  // A memory-exhaustion program the test hands to the engine (fixed input) is the behaviour under test, not load on this process.
  return (/\bwhile \((?:true|1)\)/.test(line) && !/awk '/.test(line) && !waits)
    || (/\bwhile \(Date\.now\(\) [<>]=? ?\w+/.test(line) && !/await/.test(line) && !waits)
    || (/\bfor \(;;\)/.test(line) && !waits);
}
export function generatesLoad(line: string, lines: string[] = [line], index = 0): boolean {
  return /availableParallelism\(/.test(line) || /Bun\.sleepSync\(/.test(line) || /--rerun-each\b|\brepeat-until-failure\b/.test(line)
    || busyLoop(line, lines, index)
    || /\b(?:for|while|until)\b[^\n]*\b(?:bun test|bun run test|\$\{process\.execPath\} test)\b/.test(line)
    // A counted fan-out of background commands in a generated shell program (`while [ $i -lt 200 ]; do ( ... & ) ...`).
    || /\b(?:while|until) \[ "?\$\{?\w+\}?"? -(?:lt|le|ne) \d{2,} \][^\n]*&|\bfor \w+ in \$\(seq [^)]*\)[^\n]*&/.test(line)
    || /\bstress(?:-ng)?\s+--|\byes\s*>\s*\/dev\/null|dd if=\/dev\/zero/.test(line);
}
const LOAD = lineRule((line, lines, index) => generatesLoad(line, lines, index));
const LOAD_SCRIPT_ROOTS = [{ directory: path.join(REPOSITORY, "scripts"), extension: /\.(?:tsx?|sh)$/ }];

/** Shared names and processes: what a test file does not own. */
export function sharedResource(line: string): boolean {
  const SHARED = String.raw`["'\`]\/(?:tmp|var\/tmp|dev\/shm)\/`;
  return /readdir(?:Sync)?\((?:(?:os\.)?tmpdir\(\)|["'`]\/(?:tmp|var\/tmp|dev\/shm)["'`])/.test(line)
    || /\b(?:pkill|killall)\b/.test(line)
    || new RegExp(String.raw`(?<![.\w])(?:mkdir|mkdirSync|writeFile|writeFileSync|symlink|symlinkSync|unlink|unlinkSync|rm|rmSync)\(\s*${SHARED}`).test(line)
    // The destination of a link is the second argument.
    || new RegExp(String.raw`(?<![.\w])(?:symlink|symlinkSync|link|linkSync|rename|renameSync|copyFile|copyFileSync)\([^,]+,\s*${SHARED}`).test(line)
    // A fixed name directly under the shared temporary folder, for a socket, a lock or a pid file.
    || /(?:path\.)?(?:join|resolve)\((?:os\.)?tmpdir\(\),\s*["'`][^"'`$]*\.(?:sock|lock|pid)["'`]\s*\)/.test(line)
    // A process that is not one the file started: a literal pid, the parent, every process of the group.
    || /\bprocess\.kill\(\s*(?:-?\d+|process\.ppid|0)\s*[,)]/.test(line);
}
const SHARED_TEMP = lineRule((line) => sharedResource(line));

// ---- AC-9.1: no per-test limit above today's maxima --------------------------------------------------------------
export function limitAbove(line: string, maximum: number): boolean {
  const numbers = (text: string) => Number(text.replaceAll("_", ""));
  for (const match of line.matchAll(/setDefaultTimeout\(\s*([\d_]+)/g)) if (numbers(match[1]!) > maximum) return true;
  // The limit of one test: the last argument of its call, or the `timeout` of an option object.
  const positional = /\}\s*,\s*([\d_]{4,})\s*\)\s*;?\s*$/.exec(line);
  if (positional && numbers(positional[1]!) > maximum) return true;
  const option = /\btimeout:\s*([\d_]{4,})\b/.exec(line);
  return option !== null && numbers(option[1]!) > maximum;
}

// ---- AC-7: the real boundary stays; each group lists alternatives, one of which must appear at least `times` times ----------
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/^\s*\/\/.*$/gm, "");
const REQUIRED_TOKENS: Record<string, Array<{ any: string[]; times?: number }>> = {
  "app/awaiting-source-start.test.ts": [{ any: ["deliveryWorld("], times: 3 }, { any: ["w.service.tick("], times: 3 }],
  "app/script-stage-interruption.test.ts": [{ any: ["deliveryWorld("] }, { any: ["pauseIssue("] }],
  "cli/db-vacuum.test.ts": [{ any: ["new Database("] }, { any: ["BEGIN IMMEDIATE"] }, { any: ['cli("db", "vacuum"'] }],
  "isolation/credential-relay-sandbox.test.ts": [{ any: ["startRunNetwork("] }, { any: ["network.wrap("] }, { any: ["bwrapUnavailableReason"] }, { any: ["probe(network"], times: 3 }],
  "web/refresh-position.test.ts": [{ any: ["chromium.launch"] }, { any: ["page.goto(", "signIn("], times: 3 }],
  "plugins/claude-code/claude-refresh.test.ts": [{ any: ["startCredentialRelay("] }, { any: ["startRefreshEndpoint("] }, { any: ["w.send("], times: 3 }],
  // The listener, a spawned fake gh that it runs, and each case that starts the listener.
  "app/wait-listener.test.ts": [{ any: ["new GitHubEventListener("] }, { any: ["async function fakeGh("] }, { any: ["#!/bin/sh"] }, { any: ["w.fakeGh("], times: 10 }, { any: ["w.listener("], times: 10 }],
  "execution/remote-services.test.ts": [{ any: ["remoteWorld("] }, { any: ["w.run("], times: 5 }],
  "execution/remote.test.ts": [{ any: ["remoteWorld("] }, { any: ["w.run("], times: 5 }],
  "control/control.test.ts": [{ any: ["serveControlSocket(", "running("], times: 3 }],
  "plugins/codex/agent-environment.test.ts": [{ any: ["runCodex("] }, { any: ["runCodexCheck("] }, { any: ["runCodexSteering("] }],
};
/** The text of the test titled `prefix...` in `text`, with the body of any local helper function it calls: what that one case runs. */
export function caseText(text: string, prefix: string): string | null {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s*(?:test|it)\\(\\s*["'\`]${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(line));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !(lines[end]!.trim() !== "" && indentOf(lines[end]!) <= indentOf(lines[start]!))) end += 1;
  const body = lines.slice(start, end + 1).join("\n");
  const called = [...body.matchAll(/\b([a-z]\w*)\(/g)].map((match) => match[1]!).filter((name) => !["test", "it", "expect", "await", "async", "world"].includes(name));
  const helpers = [...new Set(called)].flatMap((name) => {
    const at = lines.findIndex((line) => new RegExp(`^\\s*(?:async )?function ${name}\\(`).test(line));
    if (at < 0) return [];
    let close = at + 1;
    while (close < lines.length && !(lines[close]!.trim() !== "" && indentOf(lines[close]!) <= indentOf(lines[at]!))) close += 1;
    return [lines.slice(at, close + 1).join("\n")];
  });
  return [body, ...helpers].join("\n");
}
/** The cases of the wait listener that the plan names: each starts the real listener over a spawned fake gh itself. */
const LISTENER_CASES = ["AC-2.1 ", "AC-2.2 ", "AC-2.3 ", "AC-3.1 ", "AC-3.2 ", "AC-3.3 ", "AC-3.4 ", "AC-7.2 the delay doubles", "AC-7.2 the delay returns", "AC-7.3 ", "AC-8.4 "];
export function listenerCaseGaps(text: string, cases: string[] = LISTENER_CASES): string[] {
  return cases.flatMap((prefix) => {
    const body = caseText(code(text), prefix);
    if (body === null) return [`${prefix}: no such case`];
    return ["w.listener(", "w.fakeGh("].filter((token) => !body.includes(token)).map((token) => `${prefix}: no ${token}`);
  });
}
const countOf = (text: string, token: string) => text.split(token).length - 1;

// ---- AC-6.2: the assertions that were at risk are still in the tests that hold them ----------------------------------
interface KeptAssertions { file: string; title: string | null; fragments: string[] }
const KEPT_ASSERTIONS: KeptAssertions[] = [
  { file: "plugins/claude-code/claude-refresh.test.ts", title: "AC-34:", fragments: [">= 500"] },
  { file: "plugins/claude-code/claude-refresh.test.ts", title: "AC-35:", fragments: ["refreshCalls).toHaveLength(1)", "upstreamRequests).toEqual([])"] },
  { file: "plugins/claude-code/claude-refresh.test.ts", title: "AC-36:", fragments: ['["Bearer fresh-access"]', "toHaveLength(2)", "fresh-access", "refresh-2"] },
  { file: "plugins/codex/codex-check.test.ts", title: "executes a non-interactive verifier", fragments: ["expect(result.durationMs).toBeGreaterThanOrEqual(0)"] },
  ...["producer", "check", "steering"].flatMap((kind) => [
    { file: "plugins/codex/agent-environment.test.ts", title: `a Codex ${kind} run interrupted`, fragments: ["cleanupError", "private home"] },
    { file: "plugins/codex/agent-environment.test.ts", title: `a Codex ${kind} run consumes only resolved launch paths`, fragments: ["resolveFilesystemPath"] },
  ]),
  ...["another host is refused", "the relay's own upstream host is refused", "an IP literal is refused"].map((title) => (
    { file: "isolation/credential-relay-sandbox.test.ts", title, fragments: ["dialed", "toEqual([])", "403"] })),
  { file: "plugins/dashboard/views.test.ts", title: "serves health and login while the dashboard quota", fragments: ["toContain(99)", "toContain(50)", "health.status).toBe(200)", "login.status).toBe(200)"] },
  { file: "isolation/memory-capture-real.test.ts", title: null, fragments: ["code: 7", '"got"'] },
  { file: "tasks/script-container-real.test.ts", title: "AC-7.1: interrupting a step that runs", fragments: ["process was interrupted", "not.toContain(id)", "settled).toBe(false)"] },
  { file: "execution/remote.test.ts", title: "a script that ignores the stop request", fragments: ["--force --time 0", "--init"] },
];
/** The fragments a kept assertion needs that its test (or the whole file, for a row with no title) does not contain. */
export function missingFragments(text: string, row: Pick<KeptAssertions, "title" | "fragments">): string[] {
  const source = code(text);
  const body = row.title === null ? source : caseText(source, row.title);
  if (body === null) return [`no test titled ${row.title}`];
  return row.fragments.filter((fragment) => !body.includes(fragment));
}

// ---- AC-10.2: each scenario that was split is a test of its own, once; the old combined ones are gone -----------------
const REQUIRED_TITLES: Record<string, RegExp[]> = {
  "plugins/claude-code/claude-refresh.test.ts": [
    /^AC-34: three requests waiting on one failed refresh each get a server error/, /^AC-35: three requests waiting on one failed refresh share one refresh call/,
    /^AC-36: the next request after the shared failure tries again/,
  ],
  "plugins/codex/agent-environment.test.ts": [
    /^a Codex producer run interrupted with its private home locked/, /^a Codex check run interrupted with its private home locked/, /^a Codex steering run interrupted with its private home locked/,
    /^a Codex producer run consumes only resolved launch paths/, /^a Codex check run consumes only resolved launch paths/, /^a Codex steering run consumes only resolved launch paths/,
  ],
  "isolation/credential-relay-sandbox.test.ts": [/^another host is refused without dialing/, /^the relay's own upstream host is refused without dialing/, /^an IP literal is refused without dialing/],
  "isolation/container-launch.test.ts": [
    /^AC-1\.1: \$\{engine\}: a removal that never answers counts as done/, /^AC-1\.2: a removal that never answers, with an inspection that reaches its deadline/,
    /^AC-1\.2: a removal that never answers, with an inspection that says the container exists/, /^AC-1\.2: a removal that never answers, with an inspection the engine refuses/,
  ],
  "web/refresh-position.test.ts": [/^while an answer is held at the server its button shows that it is sending/, /^when the held answer completes the item.s page refreshes in place/],
};
const SPLIT_FILES = Object.keys(REQUIRED_TITLES);
const OLD_TITLES = [
  "shared by the waiters and the next request tries again", "other hosts, the relay's own upstream host and IP literals",
  "Codex producer, check, and steering consume only resolved launch paths", "preserves interruption errors when private-home cleanup fails",
];
export function titlesOf(text: string): string[] {
  return [...text.matchAll(/^\s*(?:test|it)(?:\.\w+)?\(\s*(["'`])((?:\\.|(?!\1).)*)\1/gm)].map((match) => match[2]!);
}

describe("deterministic tests", () => {
  test("AC-1.1 no test waits on a wall-clock budget", async () => expect(await scan(BUDGETS)).toEqual([]));
  test("AC-2.1 no test uses a fixed pause as evidence", async () => expect(await scan(PAUSES)).toEqual([]));
  test("AC-3.1 a short deadline is only used in a case with a clock the test controls", async () => expect(await scan(SHORT_DEADLINES)).toEqual([]));
  test("AC-4.1 no verdict depends on elapsed time", async () => expect(await scan(ELAPSED)).toEqual([]));
  test("AC-5.1 no simulated outcome comes from randomness or a delay", async () => expect(await scan(RANDOM)).toEqual([]));
  test("AC-8.2 no test is switched off", async () => expect(await scan(DISABLED)).toEqual([]));
  test("AC-33.1 no test or script around the tests generates load or repeats a run", async () => {
    expect(await scan(LOAD)).toEqual([]);
    expect(await scan(LOAD, LOAD_SCRIPT_ROOTS)).toEqual([]);
  });
  test("AC-55.1 no test touches what another file owns", async () => expect(await scan(SHARED_TEMP)).toEqual([]));

  test("AC-7.1 each affected scenario still runs through its real boundary", async () => {
    const missing: string[] = [];
    for (const [file, groups] of Object.entries(REQUIRED_TOKENS)) {
      const text = code(await readFile(path.join(TESTS, file), "utf8"));
      for (const group of groups) {
        const found = group.any.reduce((sum, token) => sum + countOf(text, token), 0);
        if (found < (group.times ?? 1)) missing.push(`${file}: ${group.any.join(" or ")} (at least ${group.times ?? 1}, found ${found})`);
      }
    }
    expect(missing).toEqual([]);
  });

  test("AC-7.1 each named wait-listener case starts the real listener over a spawned fake gh itself", async () => {
    expect(listenerCaseGaps(await readFile(path.join(TESTS, "app/wait-listener.test.ts"), "utf8"))).toEqual([]);
  });

  test("AC-6.2 the assertions named as at risk are still in the tests that hold them", async () => {
    const lost: string[] = [];
    for (const row of KEPT_ASSERTIONS) {
      const missing = missingFragments(await readFile(path.join(TESTS, row.file), "utf8"), row);
      if (missing.length > 0) lost.push(`${row.file} (${row.title ?? "file"}): ${missing.join(" | ")}`);
    }
    expect(lost).toEqual([]);
  });

  test("AC-6.2 the kept-assertion rule reports a test that lost an assertion or no longer exists", () => {
    const text = 'test("a case", () => {\n  expect(x).toBe(1);\n  expect(y).toEqual([]);\n});\n';
    expect(missingFragments(text, { title: "a case", fragments: ["toBe(1)", "toEqual([])"] })).toEqual([]);
    expect(missingFragments(text, { title: "a case", fragments: ["toBe(1)", "toBe(2)"] })).toEqual(["toBe(2)"]);
    expect(missingFragments(text, { title: "another case", fragments: ["toBe(1)"] })).toEqual(["no test titled another case"]);
    expect(missingFragments("// expect(y).toEqual([])\n", { title: null, fragments: ["toEqual([])"] })).toEqual(["toEqual([])"]);
  });

  test("AC-9.1 no time limit was raised", async () => {
    const over = await scan(lineRule((line) => limitAbove(line, 300_000)));
    expect(over).toEqual([]);
    const defaults = await scan(lineRule((line) => /setDefaultTimeout\(/.test(line) && limitAbove(line, 180_000)));
    expect(defaults).toEqual([]);
  });

  test("AC-10.2 each split scenario exists once and no old combined title or kind loop remains", async () => {
    const problems: string[] = [];
    for (const file of SPLIT_FILES) {
      const text = await readFile(path.join(TESTS, file), "utf8");
      const titles = titlesOf(text);
      for (const wanted of REQUIRED_TITLES[file]!) {
        const found = titles.filter((title) => wanted.test(title)).length;
        if (found !== 1) problems.push(`${file}: ${found} tests match ${wanted}`);
      }
      for (const title of new Set(titles)) if (titles.filter((other) => other === title).length > 1) problems.push(`${file}: duplicate title ${title}`);
      for (const old of OLD_TITLES) if (text.includes(old)) problems.push(`${file}: old title "${old}"`);
      if (/for \(const kind of \["run", "check", "steer"\]\)/.test(text)) problems.push(`${file}: a loop over run, check and steer`);
    }
    expect(problems).toEqual([]);
  });

  test("AC-1.2 the budget rule recognises its forms and spares a budget-free poll", () => {
    const race = ["await Promise.race([", "  arrived,", "  Bun.sleep(5_000).then(() => { throw new Error('x'); }),", "]);"];
    expect(raceAgainstSleep(race, 0)).toBe(true);
    expect(raceAgainstSleep(["const chunk = await Promise.race([reader.read(), Bun.sleep(ms).then(() => null)]);"], 0)).toBe(true);
    expect(timedOutLoop("for (let attempt = 0; attempt < 100; attempt++) {", ["for (let attempt = 0; attempt < 100; attempt++) {", "  await Bun.sleep(10);"], 0)).toBe(true);
    expect(timedOutLoop("for (let attempt = 0; attempt < 3; attempt += 1) {", ["for (let attempt = 0; attempt < 3; attempt += 1) {", "  await send();"], 0)).toBe(false);
    for (const line of [
      "const deadline = Date.now() + 4_000;",
      'throw new Error("Timed out waiting for the label write");',
      'throw new Error("not met in time");',
      // A budget that is computed, and one that lives in generated program text.
      "const chunk = await Promise.race([reader.read(), Bun.sleep(Math.max(end - Date.now(), 1)).then(() => null)]);",
      "const end = Date.now() + waitMs;",
      "const left = deadline - Date.now();",
      "    const timer = setTimeout(finish, 4000);",
      "throw new Error(`the command did not print \"${marker}\" within ${waitMs}ms`);",
    ]) expect(timedOutLoop(line), line).toBe(true);
    for (const line of ["while (!(await condition())) await Bun.sleep(10);", "await arrived;", "const timer = setTimeout(finish, 40);"]) expect(timedOutLoop(line), line).toBe(false);
    expect(raceAgainstSleep(["await Promise.race([a, b]);"], 0)).toBe(false);
    for (const spelling of [
      ["for (let tries = 0; tries < 100; tries++) {", "  if (ready()) return;", "  await Bun.sleep(10);", "}", 'throw new Error("not ready");'],
      ["while (Date.now() - began < 4_000) {", "  if (ready()) return;", "  await Bun.sleep(10);", "}"],
      ["let remaining = 50;", "while (remaining-- > 0) {", "  if (ready()) return;", "  await Bun.sleep(10);", "}", 'throw new Error("late");'],
    ]) expect(spelling.some((line, at) => timedOutLoop(line, spelling, at)), spelling.join("\n")).toBe(true);
    // The same loop with no counter and no deadline waits for the state, however long it takes.
    const control = ["while (!ready()) {", "  await Bun.sleep(10);", "}"];
    expect(control.some((line, at) => timedOutLoop(line, control, at))).toBe(false);
    // The timer on a line of its own, far from the race's first line.
    expect(raceAgainstSleep(["const outcome = await Promise.race([", "  arrived,", "  other,", "  prepared,", "  settled,", "  Bun.sleep(5_000).then(() => null),", "]);"], 0)).toBe(true);
    // The timer bound to a name above, and taken by name.
    expect(raceAgainstSleep(["const timeout = new Promise<never>((_, reject) =>", "  setTimeout(() => reject(new Error(\"late\")), 5_000));", "const answer = await Promise.race([arrived, timeout]);"], 2)).toBe(true);
    expect(raceAgainstSleep(["const giveUp = Bun.sleep(5_000);", "await Promise.race([arrived, giveUp]);"], 1)).toBe(true);
    // A race between two events, one of them bound above, is not a budget.
    expect(raceAgainstSleep(["const closed = new Promise<void>((resolve) => socket.once(\"close\", () => resolve()));", "await Promise.race([arrived, closed]);"], 1)).toBe(false);
  });

  test("AC-7.1 the listener rule needs the calls in the case itself, not elsewhere in the file", () => {
    const direct = [
      'test("AC-2.1 a completed check suite wakes", async () => {', "  const w = await world();", "  w.listener(await w.fakeGh(emit(w.dir)));", "});", "",
      'test("AC-2.2 a check suite that has not completed wakes nothing", async () => {', "  await w.dispatcher.wake(topic);", "});", "",
      'test("AC-3.1 a review wakes the change wait", () => prWake("review.submitted"));', "",
      "async function prWake(kind: string) {", "  w.listener(await w.fakeGh(emit(w.dir)));", "}",
    ].join("\n");
    expect(listenerCaseGaps(direct, ["AC-2.1 ", "AC-3.1 "])).toEqual([]);
    // The calls are in other cases of the file, and in unused code: the case that dispatches directly is caught.
    expect(listenerCaseGaps(direct, ["AC-2.2 "])).toEqual(["AC-2.2 : no w.listener(", "AC-2.2 : no w.fakeGh("]);
    expect(listenerCaseGaps(`${direct}\n// w.listener(w.fakeGh(x))`, ["AC-2.2 "]).length).toBe(2);
    expect(listenerCaseGaps(direct, ["AC-9.9 "])).toEqual(["AC-9.9 : no such case"]);
  });

  test("AC-2.1 the pause rule recognises a fixed pause and spares a budget-free loop", () => {
    for (const line of [
      "await Bun.sleep(100);", "await quiet(250);", "await new Promise((r) => setTimeout(r, 50));",
      "await page.waitForTimeout(80);", "await animated.waitForTimeout(400);", "await Bun.sleep(Math.max(end - 1, 1));", "await Bun.sleep(2 * 100);",
    ]) expect(fixedPause(line, ""), line).toBe(true);
    expect(fixedPause("while (!(await condition())) await Bun.sleep(10);", "")).toBe(false);
    expect(fixedPause("  await Bun.sleep(10);", "while (!(await condition()))")).toBe(false);
    expect(fixedPause("await arrived;", "")).toBe(false);
  });

  test("AC-3.1 the deadline rule recognises sub-second durations, in the case that uses them", () => {
    for (const line of [
      "timeLimitMs: 300,", 'interruptGrace: "50ms"', "containerProbeTimeoutMs: 500", "baseMs: 20,", 'interval: "100ms"', 'readiness: { timeout: "2s" }',
      "removeContainer(engine, name, 300)", "readyTimeoutMs: 300", "startupTimeoutSec: 0.3", "stopBudgetMs: 500",
    ]) expect(shortDeadline(line), line).toBe(true);
    for (const line of ["timeLimitMs: 30_000", 'interval: "30s"', "const parsed = parse(\"2s\")", "startupTimeoutSec: 5"]) expect(shortDeadline(line), line).toBe(false);
    // One mention of a controlled clock in the file does not cover a case that has none.
    const file = [
      'test("controlled", async () => {', "  jest.useFakeTimers();", '  run({ timeLimitMs: 300 });', "});", "",
      'test("real", async () => {', '  run({ timeLimitMs: 300 });', "});",
    ];
    expect(SHORT_DEADLINES(file, file.join("\n"))).toEqual([7]);
    // A `now` that reads the real clock, and a timestamp that is not a clock, control nothing.
    const real = ['test("real clock", async () => {', "  const checker = make({ timeLimitMs: 300, now: Date.now });", "});"];
    expect(SHORT_DEADLINES(real, real.join("\n"))).toEqual([2]);
    const readsReal = ['test("reads the real clock", async () => {', "  const checker = make({ timeLimitMs: 300, now: () => Date.now() });", "});"];
    expect(SHORT_DEADLINES(readsReal, readsReal.join("\n"))).toEqual([2]);
    const unrelated = ['test("a fixture with a now field", async () => {', '  const record = { now: "2026-01-01T00:00:00Z" };', "  run({ timeLimitMs: 300 });", "});"];
    expect(SHORT_DEADLINES(unrelated, unrelated.join("\n"))).toEqual([3]);
    const injected = ['test("own clock", async () => {', "  let at = 0;", "  run({ timeLimitMs: 300, now: () => at });", "});"];
    expect(SHORT_DEADLINES(injected, injected.join("\n"))).toEqual([]);
    const helper = ["function make() {", "  return { readyTimeoutMs: 300 };", "}", 'test("t", () => {', "  setSystemTime(new Date());", "  make();", "});"];
    expect(SHORT_DEADLINES(helper, helper.join("\n"))).toEqual([2]);
  });

  test("AC-4.2 the elapsed-time rule recognises its forms and spares other arithmetic", () => {
    expect(elapsedVerdict("expect(Date.now() - started).toBeLessThan(2_000);")).toBe(true);
    expect(elapsedVerdict("expect(performance.now() - t).toBeLessThan(500);")).toBe(true);
    expect(elapsedVerdict("expect(Math.abs(refreshed.expires - (Date.now() + HOUR))).toBeLessThan(10_000);")).toBe(true);
    expect(elapsedVerdict("expect(refreshed.expires).toBe(issuedAt + HOUR);")).toBe(false);
    expect(elapsedVerdict("expect(result.ms).toBeLessThan(5_000);")).toBe(true);
    // A duration returned from a helper and consumed as a property.
    expect(elapsedVerdict("return { reached, elapsedMs: Date.now() - started, stdout };")).toBe(true);
    expect(elapsedVerdict("expect(seen.elapsedMs).toBeLessThan(60_000);")).toBe(true);
    expect(elapsedVerdict("expect(stuck.duration).toBeGreaterThanOrEqual(100);")).toBe(true);
    const lines = ["const took = Date.now() - began;", "expect(took).toBeGreaterThanOrEqual(2_000);"];
    expect(elapsedVerdict(lines[1]!, lines, 1)).toBe(true);
    expect(elapsedVerdict('expect(argv.indexOf("--init")).toBeLessThan(argv.indexOf("--name"));')).toBe(false);
    expect(elapsedVerdict("const at = new Date(Date.now() + 31 * 60_000);")).toBe(false);
    expect(elapsedVerdict("expect(Date.parse(w.wakeAt(id)!)).toBeLessThanOrEqual(frozenNow);")).toBe(false);
    // A returned duration compared with 0 is a sanity bound on a value, but a returned duration compared with a limit is a verdict.
    expect(elapsedVerdict("expect(result.durationMs).toBeGreaterThanOrEqual(0);")).toBe(false);
    expect(elapsedVerdict("expect(result.durationMs).toBeLessThan(500);")).toBe(true);
  });

  test("AC-8.2 the switched-off rule recognises a skip that depends on CI or has no condition, and spares availability", () => {
    for (const line of [
      'test.skip("unavailable in CI", async () => {});', "if (!process.env.CI) test(\"x\", () => {});", "const run = process.env.CI ? test.skip : test;",
      'test.only("x", () => {});', 'test.todo("x");', 'xit("x", () => {});', 'describe.skip("slow", () => {});', 'test.skipIf(process.env.CI)("x", () => {});',
      'test.skipIf(true)("x", async () => {});', 'test.skipIf(false)("x", async () => {});', 'test.skipIf(process.env.SLOW_RUNNER !== undefined)("x", async () => {});',
      'test.skipIf(slowMachine)("x", async () => {});', "const run = flaky ? test.skip : test;", "const run = true ? test.skip : test;",
      'test.skipIf(unavailable || process.env.FAST)("x", async () => {});', 'test.skipIf()("x", async () => {});',
    ]) expect(disabled(line), line).toBe(true);
    for (const line of [
      "const describeSandbox = unavailable ? describe.skip : describe;", "const testSetup = Bun.which(\"bwrap\") ? test : test.skip;",
      "(reason ? describe.skip : describe)(`a run in ${engine}`, () => {", 'test.skipIf(process.getuid?.() === 0)("is ok", async () => {});',
      'describe.skipIf(unavailable !== null)("sandbox", () => {', "if (reason && process.env.CI) throw new Error(\"bwrap is required in CI\");",
    ]) expect(disabled(line), line).toBe(false);
  });

  test("AC-33.1 the load rule recognises load and repeats, and spares loops that wait", () => {
    for (const line of ["const workers = availableParallelism();", "Bun.sleepSync(5);", "bun test --rerun-each 20", "for i in 1 2 3; do bun test; done", "stress --cpu 4", "dd if=/dev/zero of=/dev/null"]) expect(generatesLoad(line), line).toBe(true);
    expect(generatesLoad("while (Date.now() <= due) {", ["while (Date.now() <= due) {", "  spin++;", "}"], 0)).toBe(true);
    expect(generatesLoad("for (;;) {", ["for (;;) {", "  spin++;", "}"], 0)).toBe(true);
    expect(generatesLoad("while (true) {", ["while (true) {", "  const chunk = await reader.read();", "}"], 0)).toBe(false);
    expect(generatesLoad("bun test --timeout 60000 --parallel")).toBe(false);
    expect(generatesLoad("const script = `i=0; while [ $i -lt 200 ]; do (sh -c 'sleep 1' &); i=$((i+1)); done`;")).toBe(true);
    expect(generatesLoad("const script = `(sh -c 'while [ ! -e /tmp/go ]; do sleep 1; done' &); echo spawned`;")).toBe(false);
  });

  test("AC-55.1 the ownership rule recognises shared names and foreign processes, and spares per-test folders", () => {
    for (const line of [
      "const names = await readdir(tmpdir());", 'await readdir("/tmp");', "await mkdir(\"/tmp/workspaces\", { recursive: true });", "execSync(\"pkill -f conveyor\");",
      'await symlink(target, "/tmp/link");', 'const socket = path.join(tmpdir(), "control.sock");', 'const lock = join(os.tmpdir(), "run.lock");', "process.kill(1234, \"SIGKILL\");",
      "process.kill(process.ppid);",
    ]) expect(sharedResource(line), line).toBe(true);
    for (const line of [
      "const folder = await mkdtemp(path.join(tmpdir(), \"conveyor-\"));", "const socket = path.join(folder, \"control.sock\");", "process.kill(child.pid, \"SIGTERM\");",
      "await rm(folder, { recursive: true, force: true });", "const names = await readdir(folder);",
    ]) expect(sharedResource(line), line).toBe(false);
  });

  test("AC-9.1 the limit rule recognises both ways a test limit is given", () => {
    expect(limitAbove("  }, 600_000);", 300_000)).toBe(true);
    expect(limitAbove("  }, { timeout: 600_000 });", 300_000)).toBe(true);
    expect(limitAbove("setDefaultTimeout(240_000);", 180_000)).toBe(true);
    expect(limitAbove("  }, 120_000);", 300_000)).toBe(false);
    expect(limitAbove("  }, { timeout: 30_000 });", 300_000)).toBe(false);
  });

  test("AC-10.2 the title rule counts a title once and finds a test that was dropped", () => {
    const text = 'test("a", () => {});\ntest(`b ${x}`, () => {});\n  it("c", () => {});';
    expect(titlesOf(text)).toEqual(["a", "b ${x}", "c"]);
    expect(titlesOf('// test("commented out")\ntest("kept", () => {});')).toEqual(["kept"]);
    expect(code('// await w.listener(\nawait w.listener(')).not.toBe('// await w.listener(\nawait w.listener(');
    expect(countOf(code("// w.listener(\n/* w.listener( */\nw.listener("), "w.listener(")).toBe(1);
  });

  test("the guards stay in place", async () => {
    // The files this guard reads and the one that reads the workflow exist and are scanned by the runner.
    expect((await readFile(GUARD_CI, "utf8")).length).toBeGreaterThan(0);
    expect(SPLIT_FILES.length).toBeGreaterThan(0);
  });
});
