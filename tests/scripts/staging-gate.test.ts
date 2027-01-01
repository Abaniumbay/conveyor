import { describe, expect, test } from "bun:test";

import {
  CLEARS_ERROR_LINE, ENVIRONMENT_WAIT, DEPLOY_ERROR_LINE, MISSING_IMAGE, NOTHING_TO_CHANGE, PASSWORD_VARIABLE, SCENARIOS,
  dashboardChecks, dashboardProblems, isFinal, options, whyTogether, type Outcome,
} from "../../scripts/staging-gate";

const scenario = (id: string) => SCENARIOS.find((entry) => entry.id === id)!;
const stopped = { kind: "stopped", fromStage: "implementation", toStage: "implementation", reason: "x" };
const sentBack = { kind: "correction", fromStage: "ci-gate", toStage: "implementation", reason: "CI failed" };
const outcome = (over: Partial<Outcome>): Outcome => ({ stage: "implementation", state: "blocked", why: "", transitions: [stopped], ciAttempts: 1, ...over });

describe("staging gate scenarios", () => {
  test("a missing command passes only when its error is shown and the item stopped once", () => {
    const check = scenario("missing-command").check;
    expect(check(outcome({ state: "stopped", why: "exited 127: npm: command not found" }))).toEqual([]);
    expect(check(outcome({ state: "stopped", why: "The cause is not known." }))).toHaveLength(2);
    expect(check(outcome({ state: "stopped", why: "127 command not found", transitions: [stopped, stopped] }))).toEqual(["it stopped 2 times"]);
  });

  test("an ordinary item passes only when it is done and never stopped", () => {
    const check = scenario("ordinary-item").check;
    expect(check(outcome({ state: "done", stage: "cleanup", transitions: [] }))).toEqual([]);
    expect(check(outcome({ state: "done", transitions: [stopped] }))).toEqual(["it stopped 1 times"]);
    expect(check(outcome({}))[0]).toContain("not done");
  });

  test("a failing CI check passes only with one send-back, its error line and one attempt", () => {
    const check = scenario("ci-fails").check;
    const recorded = { ...stopped, reason: "The same required CI failure repeated.\nCI (https://ci/x):\nERROR: staging scenario: round 2" };
    const good = outcome({ why: "The cause is not known.", transitions: [sentBack, recorded] });
    expect(check(good)).toEqual([]);
    expect(check({ ...good, ciAttempts: 2 })).toEqual(["the CI run has 2 attempts, not 1"]);
    expect(check({ ...good, transitions: [sentBack, sentBack, recorded] })).toEqual(["CI did not send it back exactly once"]);
    const inWhyOnly = outcome({ why: "It had been sent back with:\nERROR: staging scenario: x", transitions: [sentBack, { ...stopped, reason: "x" }] });
    expect(check(inWhyOnly)).toEqual([`the recorded stop reason does not show "ERROR: staging scenario"`]);
    expect(check({ ...good, state: "done" })).toContain("the item was merged although its CI check fails");
  });
});

const done = (over: Partial<Outcome> = {}) => outcome({ state: "done", stage: "cleanup", transitions: [], why: "", ...over });
const stoppedAt = (stage: string) => ({ kind: "stopped", fromStage: stage, toStage: stage, reason: "x" });
const sendBack = (reason: string) => ({ kind: "correction", fromStage: "review", toStage: "implementation", reason });

describe("container-cannot-start", () => {
  const container = scenario("container-cannot-start");
  const check = container.check;
  const good = outcome({ stage: "refinement", state: "waiting", transitions: [], blocker: `${ENVIRONMENT_WAIT}: the image ${MISSING_IMAGE} is unavailable` });
  test("passes for an item that waits for the environment, naming the missing image, and never stopped", () => expect(check(good)).toEqual([]));
  test("an item that stopped instead is reported", () => {
    expect(check({ ...good, state: "stopped", transitions: [stopped] })).toEqual(["the item is stopped, not waiting", "it stopped 1 times"]);
  });
  test("an item that went on is reported", () => {
    expect(check(done())).toEqual(expect.arrayContaining(["the item is done, not waiting", `the blocker does not show "${ENVIRONMENT_WAIT}"`]));
  });
  test("a wait for something else names every missing word", () => {
    expect(check({ ...good, blocker: "Waiting for a runner" })).toEqual([`the blocker does not show "${ENVIRONMENT_WAIT}"`, 'the blocker does not show "does-not-exist"']);
  });
  test("is final once the item waits for the environment, or stops, and not while it waits for anything else", () => {
    expect(isFinal(container, good)).toBe(true);
    expect(isFinal(container, outcome({ state: "stopped" }))).toBe(true);
    expect(isFinal(container, { ...good, blocker: "Waiting for a runner" })).toBe(false);
    expect(isFinal(container, outcome({ state: "active", transitions: [] }))).toBe(false);
  });
});

describe("deploy-fails", () => {
  const check = scenario("deploy-fails").check;
  const good = outcome({ stage: "deploy", state: "stopped", transitions: [stoppedAt("deploy")], why: `The agent says: ${DEPLOY_ERROR_LINE}` });
  test("AC-5.1 passes for one stop at deploy that shows the deploy script's error line", () => expect(check(good)).toEqual([]));
  test("AC-6.1 a stop at another stage names the stage", () => {
    expect(check({ ...good, stage: "implementation", transitions: [stoppedAt("implementation")] })).toEqual(["it stopped at implementation, not at deploy"]);
  });
  test("AC-6.2 an item that did not stop is reported", () => {
    expect(check(done())).toEqual(expect.arrayContaining(["the item is done, not stopped", "it stopped 0 times"]));
  });
  test("AC-7.1 a stop at deploy with another why is reported once", () => {
    expect(check({ ...good, why: "The cause is not known." })).toEqual([`why does not show "${DEPLOY_ERROR_LINE}"`]);
  });
});

describe("review-limit", () => {
  const check = scenario("review-limit").check;
  const limitStop = (line: string) => ({ ...stopped, fromStage: "ci-gate", reason: `Return loop guard tripped: 2 returns used (maxReturns 2); last failure: CI failed\n${line}` });
  const good = outcome({
    state: "stopped", why: "The cause is not known.",
    transitions: [sendBack("ERROR: staging scenario: round 1"), sendBack("CI failed\nERROR: staging scenario: round 2"), limitStop("ERROR: staging scenario: round 3")],
  });
  test("AC-8.1 passes for one return-limit stop that shows the last failure line, whatever the Operator's why says", () => expect(check(good)).toEqual([]));
  test("AC-9.1 a stop of another kind is not a return-limit stop", () => {
    const problems = check({ ...good, transitions: [sendBack("ERROR: staging scenario: round 1"), { ...stopped, reason: "A script step failed.\nERROR: staging scenario: round 3" }] });
    expect(problems).toEqual(['the stop is not a return-limit stop: its reason is "A script step failed."']);
  });
  test("AC-9.2 an item that never stopped is reported", () => {
    expect(check(done())).toEqual(expect.arrayContaining(["the item is done, not stopped", "it stopped 0 times"]));
  });
  test("AC-10.1 the failure of an earlier round is not enough", () => {
    const earlier = { ...good, transitions: [sendBack("ERROR: staging scenario: round 1"), sendBack("ERROR: staging scenario: round 2"), limitStop("ERROR: staging scenario: round 2")] };
    expect(check(earlier)).toEqual(['the stop shows the failure of an earlier round ("ERROR: staging scenario: round 2"), not of the last one']);
  });
  test("AC-10.2 a stop without the failure line is the only problem", () => {
    const bare = { ...good, transitions: [sendBack("ERROR: staging scenario: round 1"), { ...stopped, reason: "Return loop guard tripped: 2 returns used; last failure: CI failed" }] };
    expect(check(bare)).toEqual(["the stop does not show the failure line of the last CI run"]);
  });
  test("an item stopped at the limit without being sent back is reported", () => {
    expect(check({ ...good, transitions: [limitStop("ERROR: staging scenario: round 3")] })).toEqual(["the item was never sent back"]);
  });
});

describe("nothing-to-change", () => {
  const check = scenario("nothing-to-change").check;
  const good = outcome({ state: "stopped", merged: false, why: "The branch conveyor/9-x has no commits of its own beyond main, so there is nothing to open a pull request for." });
  test("AC-11.1 passes for one stop without a merged change that shows the phrase", () => expect(check(good)).toEqual([]));
  test("AC-11.2 a merged change is reported", () => expect(check({ ...good, merged: true })).toEqual(["a change was merged although there was nothing to change"]));
  test("AC-12.1 a done item is reported", () => expect(check(done({ merged: true }))).toContain("the item is done, not stopped"));
  test("AC-13.1 a why without the phrase is the only problem", () => {
    expect(check({ ...good, why: "exited with code 4" })).toEqual([`why does not show "${NOTHING_TO_CHANGE}"`]);
  });
});

describe("operator-clears-stop", () => {
  const check = scenario("operator-clears-stop").check;
  const cleared = { ...stopped, reason: `CI failed: ${CLEARS_ERROR_LINE}` };
  const good = done({ clearedBy: "Operator", transitions: [cleared] });
  test("AC-14.1 passes for one stop cleared by the Operator, read from the stopped transition", () => {
    expect(good.why).toBe("");
    expect(check(good)).toEqual([]);
  });
  test("AC-15.1 a stop cleared by a person is reported", () => expect(check({ ...good, clearedBy: "Person" })).toEqual(["the stop was cleared by Person, not the Operator"]));
  test("AC-16.1 a stop cleared by Conveyor is reported", () => expect(check({ ...good, clearedBy: "Conveyor" })).toEqual(["the stop was cleared by Conveyor, not the Operator"]));
  test("AC-16.2 an unrecorded clearer does not pass", () => {
    expect(check({ ...good, clearedBy: "Not recorded" })).toHaveLength(1);
    expect(check({ ...good, clearedBy: null })).toHaveLength(1);
  });
  test("AC-17.1 an item that never stopped is reported", () => expect(check(done({ clearedBy: null }))).toContain("it stopped 0 times"));
  test("AC-18.1 a reason without the trigger's line is the only problem", () => {
    expect(check({ ...good, transitions: [{ ...stopped, reason: "something else" }] })).toEqual([`the recorded stop reason does not show "${CLEARS_ERROR_LINE}"`]);
  });
  test("AC-19.1 an item that is not done is reported, also after a second stop", () => {
    expect(check({ ...good, state: "active", stage: "ci-gate" })).toEqual(["the item is active at ci-gate, not done"]);
    expect(check({ ...good, state: "stopped", transitions: [cleared, cleared] })).toEqual(expect.arrayContaining(["it stopped 2 times"]));
  });
});

describe("the dashboard's Why", () => {
  const why = "Exit code 4.\nERROR: config.json line 3\n\nIt had been sent back with:  x";
  const base = outcome({ state: "stopped", why });
  test("AC-21.1 a Why that differs from the recorded why is reported with the scenario", () => {
    expect(dashboardProblems("failing-script", base, "The cause is not known.")).toEqual(["failing-script: the dashboard's Why is not the recorded why"]);
  });
  test("AC-21.2 an empty or missing Why is a problem, not a skip", () => {
    expect(dashboardProblems("failing-script", base, "")).toHaveLength(1);
    expect(dashboardProblems("failing-script", base, null)).toHaveLength(1);
  });
  test("AC-21.3 every stopped scenario is compared, and only the one that differs has a problem", async () => {
    const items = ["missing-command", "failing-script", "ci-fails"].map((id) => ({ id, outcome: base }));
    const problems = await dashboardChecks(items, async (id) => ({ recorded: why, shown: id === "failing-script" ? "something else" : why }));
    expect(problems).toEqual(["failing-script: the dashboard's Why is not the recorded why"]);
  });
  test("AC-22.1 the same text with other whitespace passes", () => {
    expect(dashboardProblems("x", base, "Exit code 4. ERROR: config.json line 3 It had been sent back with: x")).toEqual([]);
  });
  test("AC-22.2 an item that did not end stopped is not read", async () => {
    let reads = 0;
    expect(await dashboardChecks([{ id: "ordinary-item", outcome: done() }], async () => { reads += 1; return { recorded: why, shown: null }; })).toEqual([]);
    expect(reads).toBe(0);
  });
  test("the Why is compared with the why recorded when the page was read, not when the item stopped", async () => {
    const summarized = "The Operator says: the probe failed.\nThe error, as it was recorded:\nExit code 4.";
    expect(await dashboardChecks([{ id: "failing-script", outcome: base }], async () => ({ recorded: summarized, shown: summarized }))).toEqual([]);
  });
});

describe("reading both whys together", () => {
  const reader = (values: string[]) => { let at = 0; return async () => values[Math.min(at++, values.length - 1)]!; };
  test("a recorded why that did not change is read with the page once", async () => {
    let pages = 0;
    expect(await whyTogether(reader(["a", "a"]), async () => { pages += 1; return "a"; })).toEqual({ recorded: "a", shown: "a" });
    expect(pages).toBe(1);
  });
  test("a recorded why that changed while the page was read is read again with the page", async () => {
    const shown = ["old", "new"];
    let pages = 0;
    expect(await whyTogether(reader(["old", "new", "new"]), async () => shown[pages++]!)).toEqual({ recorded: "new", shown: "new" });
    expect(pages).toBe(2);
  });
  test("a why that keeps changing stops after the last attempt with the latest pair", async () => {
    let pages = 0;
    expect(await whyTogether(reader(["1", "2", "3", "4"]), async () => `page ${++pages}`, 3)).toEqual({ recorded: "4", shown: "page 3" });
  });
});

describe("the gate's options", () => {
  const required = ["--conveyor", "c", "--home", "h", "--sample", "o/s", "--repository", "r", "--source", "o/c"];
  test("AC-25.1 no password option is accepted and the source names none", async () => {
    expect(() => options([...required, "--dashboard-password", "secret"])).toThrow("unknown option --dashboard-password");
    expect(() => options([...required, "--password", "secret"])).toThrow("unknown option --password");
    expect(await Bun.file("scripts/staging-gate.ts").text()).not.toMatch(/"--[\w-]*password/i);
    expect(PASSWORD_VARIABLE).toBe("STAGING_GATE_DASHBOARD_PASSWORD");
    expect(JSON.stringify(options(required))).not.toContain("secret");
  });
  test("AC-25.2 the existing options and the dashboard options are parsed, a repeated settings home is kept", () => {
    const parsed = options([...required, "--worker-commit-file", "w", "--settings-home", "a", "--settings-home", "b", "--dashboard", "https://conveyor.example.com", "--dashboard-user", "gate", "--container-sample", "o/c2", "--container-repository", "r2"]);
    expect(parsed).toEqual({
      conveyor: "c", home: "h", sample: "o/s", repository: "r", source: "o/c", workerCommitFile: "w", settingsHomes: ["a", "b"],
      dashboard: "https://conveyor.example.com", dashboardUser: "gate", containerSample: "o/c2", containerRepository: "r2",
    });
    expect(options(required)).toMatchObject({ dashboard: null, dashboardUser: null, workerCommitFile: null, settingsHomes: [] });
  });
});

describe("when a scenario's outcome is final", () => {
  test("a scenario waiting for the Operator is final only once the item is done, not while it is stopped", () => {
    const waiting = scenario("operator-clears-stop");
    expect(isFinal(waiting, outcome({ state: "stopped" }))).toBe(false);
    expect(isFinal(waiting, outcome({ state: "done", stage: "cleanup" }))).toBe(true);
  });

  test("any other scenario is final as soon as the item stops", () => {
    expect(isFinal(scenario("deploy-fails"), outcome({ state: "stopped" }))).toBe(true);
    expect(isFinal(scenario("deploy-fails"), outcome({ state: "active" }))).toBe(false);
  });
});
