#!/usr/bin/env bun
// The staging gate: runs the release scenarios of docs/release-testing.md on a staging installation and records the
// result as the "staging-gate" commit status of the commit staging runs. The release workflows require it.
//
//   bun run scripts/staging-gate.ts --conveyor <executable> --home <staging home> --sample <owner/repo>
//     --repository <configured id> --source <owner/repo of Conveyor> [--worker-commit-file <path>] [--settings-home <dir>]...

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
}

export interface Scenario {
  id: string;
  title: (tag: string) => string;
  body: (tag: string) => string;
  labels: string[];
  /** What is wrong with the outcome; empty when the scenario passed. */
  check: (outcome: Outcome) => string[];
}

const command = (tag: string, kind: string) => `${kind}${tag}`;
const feature = (name: string) =>
  `Add a \`${name}\` subcommand to bin/greet.mjs that prints \`Good ${name}, <name>!\`, with the same default for a missing name as the other subcommands. Add a test in test/ and mention it in README.md.`;

const isDone = (outcome: Outcome) => outcome.state === "done";
const stops = (outcome: Outcome) => outcome.transitions.filter((transition) => transition.kind === "stopped").length;
const expectThat = (problems: Array<[boolean, string]>) => problems.filter(([holds]) => !holds).map(([, problem]) => problem);
const probeFailure = (words: string[]) => (outcome: Outcome) => expectThat([
  [outcome.state === "error", `the item is ${outcome.state}, not stopped with an error`],
  [stops(outcome) === 1, `it stopped ${stops(outcome)} times`],
  ...words.map((word): [boolean, string] => [outcome.why.includes(word), `why does not show "${word}"`]),
]);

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
      [outcome.why.includes("ERROR: staging scenario"), "why does not show the CI error line"],
      [outcome.ciAttempts === 1, `the CI run has ${outcome.ciAttempts} attempts, not 1`],
    ]),
  },
];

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

function options(argv: string[]) {
  const values = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index]!, [...(values.get(argv[index]!) ?? []), argv[index + 1]!]);
  const one = (name: string): string => {
    const value = values.get(name)?.[0];
    if (!value) throw new Error(`missing ${name}`);
    return value;
  };
  return {
    conveyor: one("--conveyor"), home: one("--home"), sample: one("--sample"), repository: one("--repository"), source: one("--source"),
    workerCommitFile: values.get("--worker-commit-file")?.[0] ?? null, settingsHomes: values.get("--settings-home") ?? [],
  };
}
type Options = ReturnType<typeof options>;

const MINUTE = 60_000;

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
  const view = JSON.parse(shown.out) as { stage: string | null; state: string | null; explanation: { why?: string } | null };
  const history = JSON.parse(await must([at.conveyor, "item", "history", item, "--home", at.home, "--json"])) as { transitions: Transition[] };
  return { stage: view.stage, state: view.state, why: view.explanation?.why ?? "", transitions: history.transitions, ciAttempts: await ciAttempts(at, issue) };
}

async function ciAttempts(at: Options, issue: number): Promise<number | null> {
  const branches = JSON.parse(await must(["gh", "run", "list", "-R", at.sample, "-L", "30", "--json", "headBranch,databaseId"])) as Array<{ headBranch: string; databaseId: number }>;
  const latest = branches.find((entry) => entry.headBranch.startsWith(`conveyor/${issue}-`));
  return latest ? Number(await must(["gh", "api", `repos/${at.sample}/actions/runs/${latest.databaseId}`, "--jq", ".run_attempt"])) : null;
}

const settled = (outcome: Outcome) => ["done", "stopped", "error", "blocked", "rejected", "needs-intervention", "needs-input"].includes(outcome.state ?? "");

async function createItem(at: Options, scenario: Scenario, tag: string): Promise<number> {
  const labels = ["conveyor", ...scenario.labels].flatMap((label) => ["--label", label]);
  const url = await must(["gh", "issue", "create", "-R", at.sample, "--title", scenario.title(tag), "--body", scenario.body(tag), ...labels]);
  return Number(url.split("/").at(-1));
}

/** Creates one item per scenario, waits for each to finish or stop, and returns what was wrong with each. */
async function scenarios(at: Options, tag: string): Promise<string[]> {
  const items: Array<{ scenario: Scenario; issue: number; outcome?: Outcome }> = [];
  for (const scenario of SCENARIOS) items.push({ scenario, issue: await createItem(at, scenario, tag) });
  const deadline = Date.now() + 60 * MINUTE;
  while (items.some((item) => !item.outcome) && Date.now() < deadline) {
    await Bun.sleep(30_000);
    for (const item of items) {
      if (item.outcome) continue;
      const outcome = await outcomeOf(at, item.issue);
      if (settled(outcome)) item.outcome = outcome;
    }
  }
  const problems: string[] = [];
  for (const { scenario, issue, outcome } of items) {
    const found = outcome ? scenario.check(outcome) : ["it did not finish or stop within an hour"];
    console.log(`${found.length === 0 ? "pass" : "FAIL"}  ${scenario.id}  #${issue}${found.map((problem) => `\n        ${problem}`).join("")}`);
    problems.push(...found.map((problem) => `${scenario.id} (#${issue}): ${problem}`));
    // Closed either way, so the next run starts from a clean board; the history stays on the item.
    await run(["gh", "issue", "close", String(issue), "-R", at.sample, "--comment", "Staging scenario finished."]);
    await closeChanges(at, issue);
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
    problems = [...await settingsProblems(at), ...await scenarios(at, tag)];
  } catch (error) {
    problems = [error instanceof Error ? error.message : String(error)];
  }
  for (const problem of problems) console.log(`problem: ${problem}`);
  await record(at, commit, problems.length === 0 ? "success" : "failure", problems.length === 0 ? `All ${SCENARIOS.length} scenarios passed` : problems[0]!);
  return problems.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
