#!/usr/bin/env bun
// The staging gate: runs the release scenarios of docs/release-testing.md on a staging installation and records the
// result as the "staging-gate" commit status of the commit staging runs. The release workflows require it.
//
//   bun run scripts/staging-gate.ts --conveyor <executable> --home <staging home> --sample <owner/repo>
//     --repository <configured id> --source <owner/repo of Conveyor> [--worker-commit-file <path>] [--settings-home <dir>]...
//     --dashboard <staging dashboard address> --dashboard-user <account> [--container-sample <owner/repo> --container-repository <configured id>]
//
// The dashboard account's password is read from the environment variable STAGING_GATE_DASHBOARD_PASSWORD, never from the command line.

import { readFile } from "node:fs/promises";

export interface Transition { kind: string; fromStage: string | null; toStage: string | null; reason: string | null }
export interface Outcome {
  stage: string | null;
  state: string | null;
  /** The explanation's why, empty when the item did not stop. */
  why: string;
  transitions: Transition[];
  /** Attempts of the latest CI run of the item's change; null when it has none. */
  ciAttempts: number | null;
  /** The item's explanation's what-happened sentence; empty or absent when it did not stop. */
  whatHappened?: string;
  /** Whether a change of the item was merged; absent when the scenario does not read it. */
  merged?: boolean;
  /** Who cleared the item's stop, as the dashboard's report records it; null when none did; absent when the scenario does not read it. */
  clearedBy?: string | null;
  /** What the item waits for, as `conveyor item show` names it; absent when it waits for nothing. */
  blocker?: string;
}

export interface Scenario {
  id: string;
  title: (tag: string) => string;
  body: (tag: string) => string;
  labels: string[];
  /** The sample repository the item is created in: the main one unless this says otherwise. */
  sample?: "container";
  /** Facts beyond the item's state that the check reads. */
  facts?: Array<"merged" | "clearedBy">;
  /** What is wrong with the outcome; empty when the scenario passed. */
  check: (outcome: Outcome) => string[];
  /** When the outcome is settled, if not when the item stops or is done. */
  final?: (outcome: Outcome) => boolean;
}

/** Asked of the builder of the review-limit item: a returned item that makes no new commit stops as a CI stop, not at the return limit. */
export const REVIEW_LIMIT_INSTRUCTION = "Whatever the CI check reports, in every round commit one small change to NOTES.md (append a line) and push it, even when you cannot fix the failure.";

const command = (tag: string, kind: string) => `${kind}${tag}`;
const feature = (name: string) =>
  `Add a \`${name}\` subcommand to bin/greet.mjs that prints \`Good ${name}, <name>!\`, with the same default for a missing name as the other subcommands. Add a test in test/ and mention it in README.md.`;

const isDone = (outcome: Outcome) => outcome.state === "done";
const STOPPED_OR_DONE = ["done", "stopped", "error", "blocked", "rejected", "needs-intervention", "needs-input"];
const stops = (outcome: Outcome) => outcome.transitions.filter((transition) => transition.kind === "stopped").length;
const expectThat = (problems: Array<[boolean, string]>) => problems.filter(([holds]) => !holds).map(([, problem]) => problem);
const probeFailure = (words: string[]) => (outcome: Outcome) => expectThat([
  [outcome.state === "stopped", `the item is ${outcome.state}, not stopped`],
  [stops(outcome) === 1, `it stopped ${stops(outcome)} times`],
  ...words.map((word): [boolean, string] => [outcome.why.includes(word), `why does not show "${word}"`]),
]);

/** How an item names the environment check it waits for: an image that cannot be prepared holds items, it never stops them. */
export const ENVIRONMENT_WAIT = "Waiting for the environment";
/** The image reference of the staging sample repository whose container cannot start; no registry holds it. */
export const MISSING_IMAGE = "example.com/conveyor-staging/does-not-exist:never";
/** The line the staging deploy script writes before it fails. */
export const DEPLOY_ERROR_LINE = "ERROR: staging deploy: the target refused the release";
/** How Conveyor's recorded stop reason begins when the return limit stopped the item. */
export const RETURN_LIMIT_REASON = "Return loop guard tripped";
/** What the code host reports when a branch has nothing to open a pull request for. */
export const NOTHING_TO_CHANGE = "nothing to open a pull request for";
/** The line the sample's CI step writes the one time it fails for an item the Operator clears. */
export const CLEARS_ERROR_LINE = "ERROR: staging scenario: this check fails once";

const lastStop = (outcome: Outcome) => outcome.transitions.filter((transition) => transition.kind === "stopped").at(-1);
/** A recorded reason's `ERROR:` line, or null when it has none. */
const errorLine = (reason: string | null | undefined): string | null =>
  (reason ?? "").split("\n").map((line) => line.trim()).find((line) => line.includes("ERROR:")) ?? null;
const notStopped = (outcome: Outcome): Array<[boolean, string]> => [
  [outcome.state === "stopped", `the item is ${outcome.state}, not stopped`],
  [stops(outcome) === 1, `it stopped ${stops(outcome)} times`],
];

export const SCENARIOS: Scenario[] = [
  {
    id: "missing-command", labels: [], title: (tag) => `[probe:missing] ${tag}`, body: () => "Release scenario. The first step fails on purpose.",
    check: probeFailure(["command not found", "127"]),
  },
  {
    id: "failing-script", labels: [], title: (tag) => `[probe:fail] ${tag}`, body: () => "Release scenario. The first step fails on purpose.",
    check: probeFailure(["exited with code 4", "config.json line 3"]),
  },
  {
    id: "ordinary-item", labels: [], title: (tag) => `Add \`greet ${command(tag, "ok")}\` command`, body: (tag) => feature(command(tag, "ok")),
    check: (outcome) => expectThat([
      [isDone(outcome), `the item is ${outcome.state} at ${outcome.stage}, not done`],
      [stops(outcome) === 0, `it stopped ${stops(outcome)} times`],
    ]),
  },
  {
    id: "ci-fails", labels: ["ci-fail"], title: (tag) => `Add \`greet ${command(tag, "ci")}\` command`, body: (tag) => feature(command(tag, "ci")),
    check: (outcome) => expectThat([
      [!isDone(outcome), "the item was merged although its CI check fails"],
      [stops(outcome) === 1, `it stopped ${stops(outcome)} times`],
      [outcome.transitions.filter((t) => t.kind === "correction" && t.fromStage === "ci-gate").length === 1, "CI did not send it back exactly once"],
      [(lastStop(outcome)?.reason ?? "").includes("ERROR: staging scenario"), `the recorded stop reason does not show "ERROR: staging scenario"`],
      [outcome.ciAttempts === 1, `the CI run has ${outcome.ciAttempts} attempts, not 1`],
    ]),
  },
  {
    id: "container-cannot-start", labels: [], sample: "container", title: (tag) => `Add \`greet ${command(tag, "ct")}\` command`, body: (tag) => feature(command(tag, "ct")),
    check: (outcome) => expectThat([
      [outcome.state === "waiting", `the item is ${outcome.state}, not waiting`],
      [stops(outcome) === 0, `it stopped ${stops(outcome)} times`],
      ...[ENVIRONMENT_WAIT, "does-not-exist"].map((word): [boolean, string] => [(outcome.blocker ?? "").includes(word), `the blocker does not show "${word}"`]),
    ]),
    final: (outcome) => (outcome.state === "waiting" && (outcome.blocker ?? "").includes(ENVIRONMENT_WAIT)) || STOPPED_OR_DONE.includes(outcome.state ?? ""),
  },
  {
    id: "deploy-fails", labels: ["deploy-fail"], title: (tag) => `Add \`greet ${command(tag, "dp")}\` command`, body: (tag) => feature(command(tag, "dp")),
    check: (outcome) => {
      const stoppedAt = lastStop(outcome)?.fromStage;
      return expectThat([
        ...notStopped(outcome),
        [stoppedAt === undefined || stoppedAt === "deploy", `it stopped at ${stoppedAt}, not at deploy`],
        [outcome.why.includes(DEPLOY_ERROR_LINE), `why does not show "${DEPLOY_ERROR_LINE}"`],
      ]);
    },
  },
  {
    id: "review-limit", labels: ["review-limit"], title: (tag) => `Add \`greet ${command(tag, "rl")}\` command`, body: (tag) => `${feature(command(tag, "rl"))} ${REVIEW_LIMIT_INSTRUCTION}`,
    // Read from the stop Conveyor recorded, not from the why: the Operator's stop summary replaces the why in its own words.
    check: (outcome) => {
      const reason = lastStop(outcome)?.reason ?? "";
      const line = errorLine(reason);
      const earlier = outcome.transitions.filter((transition) => transition.kind === "correction").map((transition) => errorLine(transition.reason));
      return expectThat([
        ...notStopped(outcome),
        [reason.startsWith(RETURN_LIMIT_REASON), `the stop is not a return-limit stop: its reason is "${reason.split("\n")[0] ?? ""}"`],
        [earlier.length > 0, "the item was never sent back"],
        [line !== null, "the stop does not show the failure line of the last CI run"],
        [line === null || !earlier.includes(line), `the stop shows the failure of an earlier round ("${line}"), not of the last one`],
      ]);
    },
  },
  {
    id: "nothing-to-change", labels: [], facts: ["merged"], title: (tag) => `Make \`greet hello\` print \`Hello, <name>!\` ${tag}`,
    body: () => "The sample already does this. Change nothing: report that there is nothing to change.",
    check: (outcome) => expectThat([
      ...notStopped(outcome),
      [outcome.merged !== true, "a change was merged although there was nothing to change"],
      [outcome.why.includes(NOTHING_TO_CHANGE), `why does not show "${NOTHING_TO_CHANGE}"`],
    ]),
  },
  {
    id: "operator-clears-stop", labels: ["operator-clears-stop"], facts: ["clearedBy"], title: (tag) => `Add \`greet ${command(tag, "op")}\` command`, body: (tag) => feature(command(tag, "op")),
    check: (outcome) => expectThat([
      [isDone(outcome), `the item is ${outcome.state} at ${outcome.stage}, not done`],
      [stops(outcome) === 1, `it stopped ${stops(outcome)} times`],
      [outcome.clearedBy === "Operator", `the stop was cleared by ${outcome.clearedBy ?? "nobody"}, not the Operator`],
      [outcome.transitions.some((transition) => transition.kind === "stopped" && (transition.reason ?? "").includes(CLEARS_ERROR_LINE)), `the recorded stop reason does not show "${CLEARS_ERROR_LINE}"`],
    ]),
  },
];

/** The dashboard's Why of a stopped item must be the why Conveyor recorded, whitespace ignored. */
export function dashboardProblems(scenarioId: string, outcome: Outcome, shownWhy: string | null): string[] {
  if (outcome.state !== "stopped") return [];
  const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
  if (shownWhy === null || collapse(shownWhy) === "") return [`${scenarioId}: the dashboard shows no Why for the stopped item`];
  return collapse(shownWhy) === collapse(outcome.why) ? [] : [`${scenarioId}: the dashboard's Why is not the recorded why`];
}

/** A stopped item's why as Conveyor records it and as the dashboard shows it, read at the same moment. */
export interface WhyPair { recorded: string; shown: string | null }

/**
 * Reads the recorded why, the dashboard's Why, then the recorded why again. The Operator's stop summary can replace an
 * item's why at any time after it stopped, so a recorded why that changed while the page was read is read again with the
 * page, up to `attempts` times.
 */
export async function whyTogether(recorded: () => Promise<string>, shown: () => Promise<string | null>, attempts = 3): Promise<WhyPair> {
  let before = await recorded();
  for (let attempt = 1; ; attempt += 1) {
    const page = await shown();
    const after = await recorded();
    if (after === before || attempt >= attempts) return { recorded: after, shown: page };
    before = after;
  }
}

/** Reads the dashboard for every item that ended stopped, and only those; the problems of each, prefixed with its scenario. */
export async function dashboardChecks(items: Array<{ id: string; outcome: Outcome }>, read: (id: string) => Promise<WhyPair>): Promise<string[]> {
  const problems: string[] = [];
  for (const { id, outcome } of items) {
    if (outcome.state !== "stopped") continue;
    const { recorded, shown } = await read(id);
    problems.push(...dashboardProblems(id, { ...outcome, why: recorded }, shown));
  }
  return problems;
}

export interface DashboardAccount { address: string; username: string; password: string }
export interface DashboardSession {
  /** The text of the Why on the item's page, or null when the page shows none. */
  why(repository: string, number: number): Promise<string | null>;
  /** The actor that cleared the item's stop according to the dashboard's report, or null when no cleared stop is listed for it. */
  clearedBy(repository: string, number: number): Promise<string | null>;
  close(): Promise<void>;
}

/** Signs in to the dashboard in Chromium; rejects with a message that names the failed sign-in. The password is never part of a message. */
export async function openDashboard(account: DashboardAccount): Promise<DashboardSession> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const base = account.address.replace(/\/+$/, "");
    await page.goto(`${base}/login`, { timeout: 30_000 });
    await page.locator('input[name="username"]').fill(account.username);
    await page.locator('input[name="password"]').fill(account.password);
    const [response] = await Promise.all([
      page.waitForResponse((candidate) => candidate.request().method() === "POST" && new URL(candidate.url()).pathname === "/login", { timeout: 30_000 }),
      page.locator('button[type="submit"]').click(),
    ]);
    if (response.status() >= 400) throw new Error(`cannot sign in to the dashboard at ${base} as ${account.username}: it answered ${response.status()}, the credentials were not accepted`);
    await page.waitForLoadState("load");
    return {
      async why(repository, number) {
        await page.goto(`${base}/issues/${encodeURIComponent(repository)}/${number}`, { timeout: 30_000 });
        const why = page.locator('[data-stop-part="why"]').first();
        try { await why.waitFor({ state: "attached", timeout: 15_000 }); } catch { return null; }
        return await why.textContent();
      },
      async clearedBy(repository, number) {
        for (const actor of ["Operator", "Person", "Conveyor", "Not recorded"]) {
          const query = new URLSearchParams({ period: "7d", repository, figure: "actor-stops", value: actor });
          const answer = await page.request.get(`${base}/api/v1/reports/drilldown?${query}`);
          if (!answer.ok()) throw new Error(`the dashboard's report of stops cleared by ${actor} answered ${answer.status()}`);
          const entries = ((await answer.json()) as { drilldown: { entries: Array<{ repository: string; number: number }> } }).drilldown.entries;
          if (entries.some((entry) => entry.repository === repository && entry.number === number)) return actor;
        }
        return null;
      },
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** The Why Chromium shows on an item's dashboard page, signed in with `account`. */
export async function readDashboardWhy(account: DashboardAccount, repository: string, number: number): Promise<string | null> {
  const session = await openDashboard(account);
  try { return await session.why(repository, number); } finally { await session.close(); }
}

async function run(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

async function must(argv: string[]): Promise<string> {
  const result = await run(argv);
  if (result.code !== 0) throw new Error(`${argv.join(" ")} failed (${result.code}): ${result.err || result.out}`);
  return result.out;
}

const OPTION_NAMES = [
  "--conveyor", "--home", "--sample", "--repository", "--source", "--worker-commit-file", "--settings-home",
  "--dashboard", "--dashboard-user", "--container-sample", "--container-repository",
];
/** The variable that holds the dashboard account's password: a password on the command line would show in the process list. */
export const PASSWORD_VARIABLE = "STAGING_GATE_DASHBOARD_PASSWORD";

export function options(argv: string[]) {
  const values = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]!;
    if (!OPTION_NAMES.includes(name)) throw new Error(`unknown option ${name}`);
    values.set(name, [...(values.get(name) ?? []), argv[index + 1] ?? ""]);
  }
  const one = (name: string): string => {
    const value = values.get(name)?.[0];
    if (!value) throw new Error(`missing ${name}`);
    return value;
  };
  return {
    conveyor: one("--conveyor"), home: one("--home"), sample: one("--sample"), repository: one("--repository"), source: one("--source"),
    workerCommitFile: values.get("--worker-commit-file")?.[0] ?? null, settingsHomes: values.get("--settings-home") ?? [],
    dashboard: values.get("--dashboard")?.[0] ?? null, dashboardUser: values.get("--dashboard-user")?.[0] ?? null,
    containerSample: values.get("--container-sample")?.[0] ?? null, containerRepository: values.get("--container-repository")?.[0] ?? null,
  };
}
type Options = ReturnType<typeof options>;

const MINUTE = 60_000;

/** The dashboard account the gate signs in with; a missing part is a problem, never a skipped check. */
function dashboardAccount(at: Options): DashboardAccount {
  const password = process.env[PASSWORD_VARIABLE];
  const missing = [at.dashboard ? null : "--dashboard", at.dashboardUser ? null : "--dashboard-user", password ? null : PASSWORD_VARIABLE].filter((name) => name !== null);
  if (missing.length > 0) throw new Error(`the dashboard account is not given: ${missing.join(", ")} missing`);
  return { address: at.dashboard!, username: at.dashboardUser!, password: password! };
}

/** Waits until the coordinator and, when a file records it, the worker run `commit`. */
async function awaitBuild(at: Options, commit: string): Promise<void> {
  const deadline = Date.now() + 20 * MINUTE;
  for (;;) {
    const status = JSON.parse(await must([at.conveyor, "status", "--home", at.home, "--json"])) as { service?: { version?: { commit?: string } } };
    const coordinator = status.service?.version?.commit ?? "";
    const worker = at.workerCommitFile ? (await readFile(at.workerCommitFile, "utf8").catch(() => "")).trim() : commit;
    if (coordinator === commit && worker === commit) return;
    if (Date.now() > deadline) throw new Error(`staging does not run ${commit}: coordinator ${coordinator || "?"}, worker ${worker || "?"}`);
    await Bun.sleep(20_000);
  }
}

async function outcomeOf(at: Options, issue: number): Promise<Outcome> {
  const item = `${at.repository}:${issue}`;
  const shown = await run([at.conveyor, "item", "show", item, "--home", at.home, "--json"]);
  if (shown.code !== 0) return { stage: null, state: null, why: "", transitions: [], ciAttempts: null };
  const view = JSON.parse(shown.out) as { stage: string | null; state: string | null; blocker?: string | null; explanation: { why?: string; whatHappened?: string } | null };
  const history = JSON.parse(await must([at.conveyor, "item", "history", item, "--home", at.home, "--json"])) as { transitions: Transition[] };
  return {
    stage: view.stage, state: view.state, why: view.explanation?.why ?? "", whatHappened: view.explanation?.whatHappened ?? "",
    transitions: history.transitions, ciAttempts: await ciAttempts(at, issue), ...(view.blocker ? { blocker: view.blocker } : {}),
  };
}

/** Whether a pull request of the item's branch was merged. */
async function wasMerged(at: Options, issue: number): Promise<boolean> {
  const merged = JSON.parse(await must(["gh", "pr", "list", "-R", at.sample, "--state", "merged", "-L", "30", "--json", "headRefName"])) as Array<{ headRefName: string }>;
  return merged.some((entry) => entry.headRefName.startsWith(`conveyor/${issue}-`));
}

async function ciAttempts(at: Options, issue: number): Promise<number | null> {
  const branches = JSON.parse(await must(["gh", "run", "list", "-R", at.sample, "-L", "30", "--json", "headBranch,databaseId"])) as Array<{ headBranch: string; databaseId: number }>;
  const latest = branches.find((entry) => entry.headBranch.startsWith(`conveyor/${issue}-`));
  return latest ? Number(await must(["gh", "api", `repos/${at.sample}/actions/runs/${latest.databaseId}`, "--jq", ".run_attempt"])) : null;
}

/** Whether the outcome is final for the scenario. A scenario that waits for the Operator to clear a stop is not final while the item is stopped. */
export function isFinal(scenario: Scenario, outcome: Outcome): boolean {
  if (scenario.final) return scenario.final(outcome);
  if (scenario.facts?.includes("clearedBy")) return outcome.state === "done" || ["error", "rejected"].includes(outcome.state ?? "");
  return STOPPED_OR_DONE.includes(outcome.state ?? "");
}

async function createItem(at: Options, scenario: Scenario, tag: string): Promise<number> {
  const labels = ["conveyor", ...scenario.labels].flatMap((label) => ["--label", label]);
  const url = await must(["gh", "issue", "create", "-R", at.sample, "--title", scenario.title(tag), "--body", scenario.body(tag), ...labels]);
  return Number(url.split("/").at(-1));
}

/** The options of the sample repository a scenario's item lives in; null when the staging setup for it was not given. */
function siteOf(at: Options, scenario: Scenario): Options | null {
  if (scenario.sample !== "container") return at;
  return at.containerSample && at.containerRepository ? { ...at, sample: at.containerSample, repository: at.containerRepository } : null;
}

interface Pending { scenario: Scenario; site: Options | null; issue: number; outcome?: Outcome; last?: Outcome }

/** Reads one item's outcome once; it becomes the item's outcome only when its scenario counts it as final. */
async function observe(item: Pending, dashboard: DashboardSession): Promise<void> {
  const site = item.site!;
  const facts = item.scenario.facts ?? [];
  const outcome = await outcomeOf(site, item.issue);
  if (facts.includes("clearedBy") && outcome.state !== null) item.last = outcome;
  if (!isFinal(item.scenario, outcome)) return;
  if (facts.includes("merged")) outcome.merged = await wasMerged(site, item.issue);
  if (facts.includes("clearedBy")) outcome.clearedBy = await dashboard.clearedBy(site.repository, item.issue);
  item.outcome = outcome;
}

/** Polls every item until each is final or the hour is up; the last outcome seen stays on the item. */
async function waitForItems(items: Pending[], dashboard: DashboardSession): Promise<void> {
  const deadline = Date.now() + 60 * MINUTE;
  const open = (item: Pending) => item.site !== null && !item.outcome;
  while (items.some(open) && Date.now() < deadline) {
    await Bun.sleep(30_000);
    for (const item of items.filter(open)) await observe(item, dashboard);
  }
}

/** What is wrong with one finished item: its scenario check and its dashboard Why. */
async function problemsOf(item: Pending, dashboard: DashboardSession): Promise<string[]> {
  const { scenario, site, issue } = item;
  // At the deadline a scenario that waits for a clear still reports what it last saw (stopped, not cleared).
  const outcome = item.outcome ?? item.last;
  if (!site) return ["--container-sample and --container-repository are needed for this scenario"];
  if (!outcome) return ["it did not finish or stop within an hour"];
  const read = () => whyTogether(async () => (await outcomeOf(site, issue)).why, () => dashboard.why(site.repository, issue));
  return [...scenario.check(outcome), ...await dashboardChecks([{ id: scenario.id, outcome }], read)];
}

/** Creates one item per scenario, waits for each to finish or stop, and returns what was wrong with each. */
async function scenarios(at: Options, tag: string, dashboard: DashboardSession): Promise<string[]> {
  const items: Pending[] = [];
  for (const scenario of SCENARIOS) {
    const site = siteOf(at, scenario);
    items.push({ scenario, site, issue: site ? await createItem(site, scenario, tag) : 0 });
  }
  await waitForItems(items, dashboard);
  const problems: string[] = [];
  for (const pending of items) {
    const { scenario, site, issue } = pending;
    const found = await problemsOf(pending, dashboard);
    console.log(`${found.length === 0 ? "pass" : "FAIL"}  ${scenario.id}  #${issue}${found.map((problem) => `\n        ${problem}`).join("")}`);
    problems.push(...found.map((problem) => `${scenario.id} (#${issue}): ${problem}`));
    if (!site) continue;
    // Closed either way, so the next run starts from a clean board; the history stays on the item.
    await run(["gh", "issue", "close", String(issue), "-R", site.sample, "--comment", "Staging scenario finished."]);
    await closeChanges(site, issue);
  }
  return problems;
}

/** Closes the open pull requests a scenario item left behind. */
async function closeChanges(at: Options, issue: number): Promise<void> {
  const open = JSON.parse(await must(["gh", "pr", "list", "-R", at.sample, "--json", "number,headRefName"])) as Array<{ number: number; headRefName: string }>;
  for (const change of open.filter((entry) => entry.headRefName.startsWith(`conveyor/${issue}-`))) {
    await run(["gh", "pr", "close", String(change.number), "-R", at.sample]);
  }
}

async function settingsProblems(at: Options): Promise<string[]> {
  const problems: string[] = [];
  for (const home of at.settingsHomes) {
    const result = await run([at.conveyor, "config", "check", "--home", home]);
    if (result.code !== 0) problems.push(`the settings of ${home} are not accepted: ${(result.err || result.out).split("\n").slice(0, 3).join(" ")}`);
  }
  return problems;
}

async function record(at: Options, commit: string, state: "pending" | "success" | "failure", description: string): Promise<void> {
  await must(["gh", "api", "-X", "POST", `repos/${at.source}/statuses/${commit}`, "-f", `state=${state}`, "-f", "context=staging-gate", "-f", `description=${description.slice(0, 140)}`]);
}

async function main(): Promise<number> {
  const at = options(Bun.argv.slice(2));
  const commit = await must(["git", "rev-parse", "HEAD"]);
  const tag = `${commit.slice(0, 6)}${Math.floor(Date.now() / 1000).toString(36).slice(-3)}`;
  await record(at, commit, "pending", "Staging scenarios are running");
  let problems: string[];
  try {
    await awaitBuild(at, commit);
    const dashboard = await openDashboard(dashboardAccount(at));
    try { problems = [...await settingsProblems(at), ...await scenarios(at, tag, dashboard)]; } finally { await dashboard.close(); }
  } catch (error) {
    problems = [error instanceof Error ? error.message : String(error)];
  }
  for (const problem of problems) console.log(`problem: ${problem}`);
  await record(at, commit, problems.length === 0 ? "success" : "failure", problems.length === 0 ? `All ${SCENARIOS.length} scenarios passed` : problems[0]!);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
