import { describe, expect, test } from "bun:test";

import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";
import { changeTopic, ciTopic } from "../../src/events/topics";

const registry = createTaskRegistry();
const LOCATOR = { artifact: "quality-report", path: "quality-report.json" };
const SHA = "0123456789abcdef0123456789abcdef01234567";
type Check = { id: string; title: string; status: "pass" | "fail"; summary: string; violations: { file: string; line?: number; message: string }[] };
const check = (id: string, status: "pass" | "fail", extra: Partial<Check> = {}): Check => ({ id, title: id[0]!.toUpperCase() + id.slice(1), status, summary: `${id} summary`, violations: [], ...extra });
const report = (checks: Check[]) => JSON.stringify({ version: 1, checks });
const entry = (content: string, path = "quality-report.json", error?: string) => ({ runId: "r1", artifactId: "a1", path, content, ...(error === undefined ? {} : { error }) });
const runOf = (name: string, state: string) => ({ id: name, name, state, url: null, rerunnable: false, hasLog: false, log: null });
const settled = (head: string) => ({ headSha: head, awaitingStart: [], runs: [runOf("Tests", "passed")] });
const changeOf = (headSha: string) => ({ ref: { provider: "github", id: "github:o/r#pr-5", number: 5 }, url: "https://x/pull/5", headSha });

interface Options {
  mode?: "required" | "advisory" | "disabled"; quality?: object | null; head?: string; ci?: unknown; change?: unknown;
  reports?: (commit: string) => Promise<unknown[]> | unknown[]; live?: string[]; getChange?: () => Promise<unknown>; noReports?: boolean;
}
async function run(options: Options = {}) {
  const head = options.head ?? "h1";
  const calls = { reports: [] as unknown[][], getChange: 0 };
  const lives = [...(options.live ?? [])];
  const provider = options.noReports ? {} : { async reports(...args: unknown[]) { calls.reports.push(args); return options.reports ? options.reports(args[1] as string) : []; } };
  const mode = options.mode ?? "required";
  const quality = options.quality === undefined ? LOCATOR : options.quality;
  const context = {
    repository: { id: "repo", address: "o/r", ciMode: mode },
    change: "change" in options ? options.change : changeOf(head),
    ci: "ci" in options ? options.ci : settled(head),
  } as unknown as Partial<TaskContext>;
  const deps = {
    config: { repositories: { repo: { ci: { mode, ...(quality === null ? {} : { quality }) } } } },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" }, issueId: "i1",
    codeHost: { async getChange() { calls.getChange++; if (options.getChange) return options.getChange(); return { headSha: lives.length > 1 ? lives.shift()! : (lives[0] ?? head) }; } },
    ci: { provider: () => provider },
  };
  const result = await runTask(registry.require("change.qualityPassed"), { context, config: {}, deps, instance: { id: "quality", stage: "review", idempotencyKey: "k", resumed: false } } as never);
  return { result, calls };
}
const message = (result: TaskResult) => (result as { message: string }).message;
const failed = async (options: Options) => { const { result } = await run(options); expect(result.status).toBe("fail"); return message(result); };
const withReport = (checks: Check[], extra: Options = {}): Options => ({ reports: () => [entry(report(checks))], ...extra });
const violations = (n: number, file = "src/f.ts") => Array.from({ length: n }, (_, i) => ({ file, line: i + 1, message: `v${String(i + 1).padStart(2, "0")}` }));

describe("change.qualityPassed", () => {
  test("AC-1.1 passes without reading anything when no quality locator is configured", async () => {
    const { result, calls } = await run({ quality: null, ci: { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "running")] } });
    expect(result.status).toBe("pass");
    expect((result as { output: { message: string } }).output.message).toContain("no quality report is configured");
    expect(calls.reports).toEqual([]);
    expect(calls.getChange).toBe(0);
    const bare = await run({ quality: null, ci: null, change: null });
    expect(bare.result.status).toBe("pass");
  });

  test("AC-2.1 passes immediately with CI disabled even with a locator", async () => {
    const { result, calls } = await run({ mode: "disabled", ci: { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "running")] } });
    expect(result.status).toBe("pass");
    expect((result as { output: { message: string } }).output.message).toContain("no quality report is configured");
    expect(calls.reports).toEqual([]);
    expect(calls.getChange).toBe(0);
    expect((await run({ mode: "required", ci: { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "running")] } })).result.status).toBe("pending");
  });

  test("AC-3.1 is pending while the head's CI is unfinished and never reads reports", async () => {
    const shapes = [
      { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "queued")] },
      { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "running")] },
      { headSha: "h1", awaitingStart: ["Tests"], runs: [] },
      { headSha: "h1", awaitingStart: [], runs: [runOf("Lint", "passed"), runOf("Tests", "running")] },
    ];
    for (const ci of shapes) {
      const { result, calls } = await run({ ci });
      expect(result.status).toBe("pending");
      expect(message(result)).toContain("CI");
      expect(calls.reports).toEqual([]);
      expect(calls.getChange).toBe(0);
    }
  });

  test("AC-3.2 accepts only current-head CI evidence", async () => {
    for (const ci of [settled("h1"), null]) {
      const { result, calls } = await run({ head: "h2", ci });
      expect(result.status).toBe("pending");
      expect(calls.reports).toEqual([]);
    }
  });

  test("AC-3.3 and AC-4.1 wake on the head's CI topic and the change topic", async () => {
    for (const mode of ["required", "advisory"] as const) {
      for (const ci of [{ headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "running")] }, { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "queued")] }, { headSha: "h1", awaitingStart: ["Tests"], runs: [] }]) {
        const { result, calls } = await run({ mode, ci });
        expect(result.status).toBe("pending");
        const wait = (result as { waitFor: { kind: string; topics: string[] } }).waitFor;
        expect(wait.kind).toBe("ci");
        expect(wait.topics).toContain(ciTopic("o/r", "h1"));
        expect(wait.topics).toContain(changeTopic("o/r", 5));
        expect(calls.reports).toEqual([]);
      }
    }
  });

  test("AC-4.2 an advisory CI that settled with unrelated non-green runs still evaluates the report", async () => {
    const ci = { headSha: "h1", awaitingStart: [], runs: [runOf("Lint", "failed"), runOf("Docs", "cancelled"), runOf("Win", "skipped"), runOf("Tests", "passed")] };
    const ok = await run({ mode: "advisory", ci, reports: () => [entry(report([check("lint", "pass")]))] });
    expect(ok.result.status).toBe("pass");
    expect(ok.calls.reports).toHaveLength(1);
    const bad = await failed({ mode: "advisory", ci, ...withReport([check("lint", "fail")]) });
    expect(bad).toContain("lint");
    expect(bad).not.toContain("CI run");
  });

  test("AC-5.1 passes with one valid report and asks the provider for the live head with the locator and runs", async () => {
    const { result, calls } = await run({ head: SHA, ci: settled(SHA), reports: () => [entry(report([check("lint", "pass"), check("size", "pass")]))] });
    expect(result.status).toBe("pass");
    expect(calls.reports).toHaveLength(1);
    const [, commit, runs, locator, options] = calls.reports[0]!;
    expect(commit).toBe(SHA);
    expect(locator).toEqual(LOCATOR);
    expect(runs).toEqual([{ id: "Tests", name: "Tests", url: null, state: "passed", canRerun: false, hasLog: false }]);
    expect(options).toEqual({ maxBytes: 1_048_576 });
  });

  test("AC-5.2 the status decides, not the presence of violations", async () => {
    const { result } = await run(withReport([check("lint", "pass", { violations: [{ file: "src/a.ts", line: 3, message: "note" }] })]));
    expect(result.status).toBe("pass");
  });

  test("AC-5.3 one failed check among passing ones fails", async () => {
    expect((await run(withReport([check("a", "pass"), check("b", "pass"), check("c", "fail")]))).result.status).toBe("fail");
  });

  test("AC-6.1 a missing report names the artifact, pattern and full head", async () => {
    const { result } = await run({ head: SHA, ci: settled(SHA), quality: { artifact: "quality-report", path: "reports/**/quality-report.json" }, reports: () => [] });
    expect(result.status).toBe("fail");
    expect(message(result)).toContain("quality-report");
    expect(message(result)).toContain("reports/**/quality-report.json");
    expect(message(result)).toContain(SHA);
    expect((result as { route?: unknown }).route).toBeUndefined();
  });

  test("AC-6.2 a missing report waits for unfinished CI and fails once an advisory CI settled", async () => {
    const waiting = await run({ ci: { headSha: "h1", awaitingStart: [], runs: [runOf("Tests", "running")] }, reports: () => [] });
    expect(waiting.result.status).toBe("pending");
    expect(waiting.calls.reports).toEqual([]);
    const text = await failed({ mode: "advisory", head: SHA, ci: { headSha: SHA, awaitingStart: [], runs: [runOf("Lint", "failed")] }, reports: () => [] });
    expect(text).toContain("quality-report");
    expect(text).toContain("quality-report.json");
    expect(text).toContain(SHA);
  });

  test("AC-7.1 multiple matches are ambiguous and name the count and paths", async () => {
    const ok = report([check("a", "pass")]);
    const text = await failed({ reports: () => [entry(ok, "a/quality-report.json"), entry(ok, "b/quality-report.json")] });
    for (const part of ["ambiguous", "2", "a/quality-report.json", "b/quality-report.json", "quality-report"]) expect(text).toContain(part);
    expect(text).not.toContain("passed");
  });

  test("AC-7.2 ambiguity wins over a malformed match", async () => {
    const text = await failed({ reports: () => [entry(report([check("a", "pass")]), "a/q.json"), entry("not json", "b/q.json")] });
    expect(text).toContain("ambiguous");
    expect(text).toContain("a/q.json");
    expect(text).toContain("b/q.json");
    expect(text).not.toContain("not valid JSON");
  });

  test("AC-8.1 a malformed single report is unusable and never echoes report text", async () => {
    const variants: [string, string][] = [
      ["SECRET-TOKEN not json", "not valid JSON"],
      ["[]", "JSON object"],
      [JSON.stringify({ version: 2, checks: [] }), "version"],
      [report([check("a", "pass", { status: "maybe" as never })]), "status"],
      [JSON.stringify({ version: 1, checks: [{ ...check("a", "pass"), "SECRET-TOKEN x": 1 }] }), "unrecognized"],
      [report([check("a", "pass"), check("a", "pass")]), "duplicate check id"],
      [report([check("a", "fail", { violations: [{ file: "../etc/passwd", message: "x" }] })]), "file"],
    ];
    for (const [content, rule] of variants) {
      const text = await failed({ reports: () => [entry(content)] });
      for (const part of ["unusable", "quality-report", "quality-report.json", rule]) expect(text).toContain(part);
      expect(text).not.toContain("SECRET-TOKEN");
      expect(text).not.toContain("No quality report matched");
      expect(text).not.toContain("failed check");
    }
  });

  test("AC-8.2 a provider-flagged error or oversize content is unusable", async () => {
    const flagged = await failed({ reports: () => [entry("", "quality-report.json", "larger than the limit")] });
    for (const part of ["unusable", "quality-report", "quality-report.json", "larger than the limit"]) expect(flagged).toContain(part);
    const big = await failed({ reports: () => [entry("x".repeat(1_048_577))] });
    for (const part of ["unusable", "quality-report.json", "1048576"]) expect(big).toContain(part);
  });

  test("AC-9.1 names each failed check by id, title and summary in order and omits passing ones", async () => {
    const text = await failed(withReport([
      check("lint", "fail", { title: "Lint rules", summary: "3 files violate lint" }),
      check("types", "pass", { title: "Types", summary: "types are fine" }),
      check("size", "fail", { title: "Bundle size", summary: "bundle is 12 kB over budget" }),
    ]));
    const order = ["lint", "Lint rules", "3 files violate lint", "size", "Bundle size", "bundle is 12 kB over budget"].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).not.toContain("types are fine");
    expect(text).not.toContain("types");
  });

  test("AC-9.2 a failed check without violations still reports id, title and summary", async () => {
    const text = await failed(withReport([check("docs", "fail", { title: "Docs", summary: "README is stale" })]));
    for (const part of ["docs", "Docs", "README is stale"]) expect(text).toContain(part);
  });

  // 50 checks of 20 maximal violations would exceed the 1 MiB byte limit, so each check carries 10 (500 in all).
  test("AC-9.3 the message stays bounded for the largest accepted report and keeps every check's identity and summary", async () => {
    const checks: Check[] = Array.from({ length: 50 }, (_, i) => ({
      id: `${String(i).padStart(2, "0")}-${"c".repeat(61)}`, title: `${String(i).padStart(2, "0")}${"t".repeat(198)}`, status: "fail" as const,
      summary: `${String(i).padStart(2, "0")}${"s".repeat(998)}`,
      violations: Array.from({ length: 10 }, (_, j) => ({ file: "f".repeat(512), line: j + 1, message: `${"m".repeat(990)}${j}` })),
    }));
    const content = report(checks);
    expect(new TextEncoder().encode(content).length).toBeLessThan(1_048_576);
    const text = await failed({ reports: () => [entry(content)] });
    expect(text.length).toBeLessThan(200_000);
    let from = 0;
    for (const item of checks) {
      for (const part of [item.id, item.title, item.summary]) {
        const at = text.indexOf(part, from);
        expect(at).toBeGreaterThanOrEqual(from);
        from = at;
      }
    }
    const shown = text.split("\n").filter((line) => line.startsWith("    ") && !line.includes("omitted")).length;
    const omitted = [...text.matchAll(/and (\d+) more violations? omitted/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    expect(shown + omitted).toBe(500);
    expect(omitted).toBeGreaterThan(0);
  });

  test("AC-10.1 a violation with a line is shown as file:line message", async () => {
    const text = await failed(withReport([check("lint", "fail", { violations: [{ file: "src/a.ts", line: 12, message: "Unused import" }, { file: "src/deep/b.ts", line: 1, message: "Missing header" }] })]));
    expect(text.indexOf("src/a.ts:12 Unused import")).toBeGreaterThan(-1);
    expect(text.indexOf("src/deep/b.ts:1 Missing header")).toBeGreaterThan(text.indexOf("src/a.ts:12 Unused import"));
  });

  test("AC-11.1 a violation without a line is shown as file message", async () => {
    const text = await failed(withReport([check("lint", "fail", { violations: [{ file: "src/b.ts", message: "Missing header" }, { file: "src/a.ts", line: 7, message: "Too long" }, { file: "README.md", message: "Stale" }] })]));
    const order = ["src/b.ts Missing header", "src/a.ts:7 Too long", "README.md Stale"].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const part of ["src/b.ts:", "README.md:", "undefined", "null"]) expect(text).not.toContain(part);
  });

  test("AC-12.1 more than 20 violations show the first 20 and the exact omitted count", async () => {
    const text = await failed(withReport([check("lint", "fail", { violations: violations(25) })]));
    for (let i = 1; i <= 20; i++) expect(text).toContain(`v${String(i).padStart(2, "0")}`);
    for (let i = 21; i <= 25; i++) expect(text).not.toContain(`v${i}`);
    expect(text).toMatch(/5 .*omitted/);
    expect(text).not.toMatch(/(25|20) .*omitted/);
  });

  test("AC-12.2 exactly 20 shows no suffix and 21 omits one", async () => {
    const twenty = await failed(withReport([check("lint", "fail", { violations: violations(20) })]));
    expect(twenty).toContain("v20");
    expect(twenty).not.toContain("omitted");
    const twentyOne = await failed(withReport([check("lint", "fail", { violations: violations(21) })]));
    expect(twentyOne).toContain("v20");
    expect(twentyOne).not.toContain("v21");
    expect(twentyOne).toMatch(/1 more violation omitted/);
  });

  test("AC-12.3 the limit is per check", async () => {
    const two = await failed(withReport([check("one", "fail", { violations: violations(25) }), check("two", "fail", { violations: violations(25) })]));
    expect(two.match(/src\/f\.ts:\d+ v\d+/g)).toHaveLength(40);
    expect(two.match(/5 more violations omitted/g)).toHaveLength(2);
    const many = await failed(withReport([check("one", "fail", { violations: violations(200) })]));
    expect(many.match(/src\/f\.ts:\d+ v\d+/g)).toHaveLength(20);
    expect(many).toContain("180 more violations omitted");
  });

  test("AC-12.4 a passing check's violations are never shown or counted", async () => {
    const text = await failed(withReport([
      check("lint", "fail", { violations: violations(2) }),
      check("size", "pass", { violations: violations(30).map((violation) => ({ ...violation, message: "PASSING-NOTE" })) }),
    ]));
    expect(text).toContain("v02");
    expect(text).not.toContain("PASSING-NOTE");
    expect(text).not.toContain("omitted");
  });

  test("AC-13.1 a head that moves during retrieval discards every outcome and waits", async () => {
    const outcomes = [report([check("a", "pass")]), "[]", report([check("a", "fail")]), "not json"];
    for (const [index, content] of outcomes.entries()) {
      const { result, calls } = await run({ live: ["h1", "h2"], reports: () => (index === 1 ? [] : [entry(content)]) });
      expect(result.status).toBe("pending");
      expect(message(result)).toContain("h1");
      expect(message(result)).toContain("h2");
      expect((result as { waitFor: { topics: string[] } }).waitFor.topics).toContain(changeTopic("o/r", 5));
      expect(calls.reports).toHaveLength(1);
      expect(calls.getChange).toBe(2);
    }
  });

  test("AC-13.2 a head already different from the loaded one waits without reading reports", async () => {
    const { result, calls } = await run({ live: ["h2"] });
    expect(result.status).toBe("pending");
    expect(message(result)).toContain("h1");
    expect(message(result)).toContain("h2");
    expect(calls.reports).toEqual([]);
  });

  test("AC-13.3 re-evaluation reads only the replacement head", async () => {
    const { result, calls } = await run({ head: "h2", live: ["h2"], reports: () => [entry(report([check("a", "pass")]))] });
    expect(result.status).toBe("pass");
    expect(calls.reports.map((args) => args[1])).toEqual(["h2"]);
  });

  test("AC-14.1 a provider error is an infrastructure error", async () => {
    const cause = new Error("503 Service Unavailable");
    const first = run({ reports: () => { throw cause; } });
    await expect(first).rejects.toBeInstanceOf(InfrastructureError);
    await first.catch((error: InfrastructureError) => expect(error.cause).toBe(cause));
    await expect(run({ reports: () => { throw new InfrastructureError("rate limited"); } })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("AC-14.2 a provider that cannot read reports is an infrastructure error", async () => {
    await expect(run({ noReports: true })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("AC-14.3 an error reading the live head is an infrastructure error", async () => {
    let read = false;
    const rejected = run({ getChange: async () => { throw new Error("GitHub unavailable"); }, reports: () => { read = true; return []; } });
    await expect(rejected).rejects.toBeInstanceOf(InfrastructureError);
    expect(read).toBe(false);
  });
});
