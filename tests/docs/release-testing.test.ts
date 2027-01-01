import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { CLEARS_ERROR_LINE, ENVIRONMENT_WAIT, DEPLOY_ERROR_LINE, MISSING_IMAGE, NOTHING_TO_CHANGE, REVIEW_LIMIT_INSTRUCTION, SCENARIOS } from "../../scripts/staging-gate";

const ROOT = path.join(import.meta.dir, "../..");
const guide = () => readFile(path.join(ROOT, "docs/release-testing.md"), "utf8");
const NEW_IDS = ["container-cannot-start", "deploy-fails", "review-limit", "nothing-to-change", "operator-clears-stop"];

/** The table rows of the scenario table: number, scenario, start, passes. */
async function rows(): Promise<Array<{ number: number; scenario: string; start: string; passes: string }>> {
  return (await guide()).split("\n").flatMap((line) => {
    const cells = /^\| (\d+) \|(.*)\|\s*$/.exec(line)?.[0].split("|").map((cell) => cell.trim());
    return cells && cells.length === 6 ? [{ number: Number(cells[1]), scenario: cells[2]!, start: cells[3]!, passes: cells[4]! }] : [];
  });
}
const rowOf = async (id: string) => {
  const found = (await rows()).filter((row) => row.scenario.includes(`\`${id}\``));
  expect(found).toHaveLength(1);
  return found[0]!;
};

describe("docs/release-testing.md", () => {
  test("AC-26.1 each new scenario has one row that says how to start it and when it passes", async () => {
    const all = await rows();
    expect(new Set(all.map((row) => row.number)).size).toBe(all.length);
    for (const id of NEW_IDS) {
      const row = await rowOf(id);
      expect(row.start).not.toBe("");
      expect(row.passes).not.toBe("");
    }
    expect((await rowOf("container-cannot-start")).passes).toContain(ENVIRONMENT_WAIT);
    expect((await rowOf("deploy-fails")).passes).toContain(DEPLOY_ERROR_LINE);
    const review = (await rowOf("review-limit")).passes;
    expect(review).toContain("once");
    expect(review).toContain("failure line of the last CI run");
    expect((await rowOf("nothing-to-change")).passes).toContain(NOTHING_TO_CHANGE);
    const operator = (await rowOf("operator-clears-stop")).passes;
    expect(operator).toContain("cleared by the Operator");
    expect(operator).toContain("done");
    expect(operator).toContain(CLEARS_ERROR_LINE);
  });

  test("AC-3.1: scenario 5 passes on the recorded stop reason's ERROR line", async () => {
    const row = (await rows()).find((entry) => entry.number === 5)!;
    const passes = row.passes.replace(/\s+/g, " ");
    expect(passes).toContain("recorded stop reason");
    expect(passes).toContain("`ERROR:`");
    expect(passes).toContain("rewrites the why in its own words");
    expect(passes).toContain("once");
    expect(passes).toContain("one attempt");
  });

  test("AC-20.2 each new id is in SCENARIOS once and in the table once", async () => {
    for (const id of NEW_IDS) {
      expect(SCENARIOS.filter((scenario) => scenario.id === id)).toHaveLength(1);
      await rowOf(id);
    }
    expect(new Set(SCENARIOS.map((scenario) => scenario.id)).size).toBe(SCENARIOS.length);
  });

  test("AC-4.1 the unstartable container is an image the engine cannot pull, never a script exit code", async () => {
    const text = await guide();
    const setup = text.slice(text.indexOf("**Container that cannot start"), text.indexOf("**Deploy that fails")).replace(/\s+/g, " ");
    expect(setup).toContain(MISSING_IMAGE);
    expect(setup).toContain("example.com/");
    expect(setup).toContain("the container engine itself fails");
    expect(`${setup}${SCENARIOS.find((scenario) => scenario.id === "container-cannot-start")!.body("t")}`).not.toMatch(/exit (125|126|127|\$\?)/);
  });

  test("AC-5.2 the deploy script of the guide writes the line the check expects and fails", async () => {
    const text = await guide();
    const script = text.slice(text.indexOf("`stages/deploy.sh`"), text.indexOf("- **Review limit"));
    expect(script).toContain(`echo "${DEPLOY_ERROR_LINE}"`);
    expect(script).toMatch(/exit 1/);
  });

  test("AC-20.1 no new scenario is started by a title marker and only the first probe step reads one", async () => {
    const text = await guide();
    for (const id of NEW_IDS) {
      const scenario = SCENARIOS.find((entry) => entry.id === id)!;
      expect(scenario.title("t") + scenario.body("t")).not.toContain("[probe:");
      const row = await rowOf(id);
      expect(scenario.labels.length > 0 || row.start.length > 0).toBe(true);
    }
    const setup = text.slice(text.indexOf("### Setup for the stops"), text.indexOf("## 4. Scenarios"));
    expect(setup).not.toContain("[probe:");
    expect(setup.replace(/\s+/g, " ")).toContain("never from a title");
  });

  test("AC-27.1 the guide holds the setup of each new scenario and names the labels the scenarios use", async () => {
    const text = await guide();
    const setup = text.slice(text.indexOf("### Setup for the stops"), text.indexOf("## 4. Scenarios"));
    for (const part of ["Container that cannot start", "Deploy that fails", "Review limit", "Nothing to change", "The Operator clears a stop"]) expect(setup).toContain(part);
    for (const needed of ["maxReturns: 2", "web.steering", "recovery.enabled: true", "stages/deploy.sh", "settings:"]) expect(setup).toContain(needed);
    for (const id of NEW_IDS) for (const label of SCENARIOS.find((scenario) => scenario.id === id)!.labels) expect(text).toContain(`\`${label}\``);
  });

  test("AC-8.1 the review-limit item asks the builder to commit in every round, and the guide says so", async () => {
    const body = SCENARIOS.find((scenario) => scenario.id === "review-limit")!.body("tag");
    expect(body).toContain(REVIEW_LIMIT_INSTRUCTION);
    expect((await guide()).replace(/\s+/g, " ")).toContain("commit one small change to `NOTES.md` in every round");
  });

  test("AC-28.1 the stops are no longer listed as unscripted or without a trigger", async () => {
    const text = (await guide()).replace(/\s+/g, " ");
    expect(text).not.toContain("Not scripted yet; run them by hand");
    expect(text).not.toContain("has no reliable trigger yet");
    for (const gone of ["the image or container cannot start", "a deploy script fails", "the review limit is reached", "the agent finds nothing to change"]) expect(text).not.toContain(gone);
    expect(text).toContain("an agent stops and offers options");
  });

  test("AC-29.1 the gate command shows the dashboard address and account, and the password only as a variable", async () => {
    const text = await guide();
    const block = /```sh\n([\s\S]*?scripts\/staging-gate\.ts[\s\S]*?)```/.exec(text)![1]!;
    expect(block).toContain("--dashboard https://conveyor.example.com");
    expect(block).toContain("--dashboard-user");
    expect(block).toContain("STAGING_GATE_DASHBOARD_PASSWORD=");
    expect(block).not.toMatch(/--[\w-]*password/i);
    expect(text).toContain("scenarios 1 (inside every item), 2 to 10");
  });
});
