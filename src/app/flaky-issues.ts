// Repair issues for flaky tests: one standalone issue per flaky test in the repository where it failed, enrolled like any other
// issue, carrying the evidence and criteria that ask for the cause to be removed. A test that already has an open issue gets new
// evidence as a comment; one that comes back after its repair issue was completed gets a new issue that links the old one.
// Conveyor never closes an issue. The write is planned first (a tracking row) and the source observed before it is repeated, so
// a crash between the source accepting the issue and Conveyor noting it never produces a second issue.

import { createHash } from "node:crypto";

import type { ConveyorConfig } from "../config/load";
import { displayFlakyTest, type FlakyDetection, type FlakyEvidence, type FlakyTests, type FlakyTracking } from "../db/flaky";
import { log } from "../log/logger";
import { parseManagedSections, renderAcceptanceCriteriaSection, upsertManagedSection } from "../source/managed-sections";
import type { ItemComments, ItemReader, IssueSourceAdapter } from "../source/types";
import type { FlakyIssueFiling } from "../tasks/deps";
import type { RepositorySync } from "./repository-sync";
import { ciFlakyPolicy } from "../config/schema";

const ERROR_CHARS = 2_000;

/** The acceptance criteria every flaky-test issue asks for: the cause removed, with no way around it. */
export const FLAKY_CRITERIA = [
  { id: "AC-1", text: "The cause of the flakiness is found and removed, so the affected test passes or fails by what the code does and not by timing, order, shared state or load." },
  { id: "AC-2", text: "The affected test stays enabled: it is not skipped, disabled, quarantined or excluded from the run." },
  { id: "AC-3", text: "The affected assertion keeps its full coverage: no assertion is removed or weakened to make the test pass." },
  { id: "AC-4", text: "A retry around the affected test (a rerun, a retry wrapper or a loop) is not a fix and does not count." },
  { id: "AC-5", text: "The affected test passes at least 20 consecutive executions under comparable parallel test load, with the rest of the test suite running alongside it." },
  { id: "AC-6", text: "The fix pull request description states the number of passing stress executions." },
] as const;

export interface FlakyIssueDeps {
  config: Pick<ConveyorConfig, "repositories">;
  store: { flakyTests(): FlakyTests };
  sync: Pick<RepositorySync, "createIssue">;
  /** The item source for a repository, fenced at its pause. */
  source: (repositoryId: string) => Pick<ItemReader, "getIssue"> & Pick<IssueSourceAdapter, "listIssues"> & Pick<ItemComments, "addComment">;
  clock?: () => Date;
}

const digest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const marker = (key: string, trackingId: number) => `<!-- conveyor:flaky-test:${digest(key)}:${trackingId} -->`;

function boundedError(error: string | null): string {
  if (!error?.trim()) return "(the report gave no error text)";
  return error.length > ERROR_CHARS ? `${error.slice(0, ERROR_CHARS)}\n[Error text truncated by Conveyor.]` : error;
}

const unique = (values: Array<string | null>) => [...new Set(values.filter((value): value is string => value !== null && value !== ""))];

function evidenceSection(detection: FlakyDetection): string {
  const failing = detection.evidence.filter((item) => item.role === "failing" || item.role === "base");
  const latest = [...failing].reverse().find((item) => item.error) ?? failing.at(-1);
  const commits = (role: FlakyEvidence["role"]) => unique(detection.evidence.filter((item) => item.role === role).map((item) => item.commit));
  const runs = (roles: FlakyEvidence["role"][]) => unique(detection.evidence.filter((item) => roles.includes(item.role)).map((item) => item.runRef));
  const list = (values: string[]) => values.length > 0 ? values.map((value) => `  - ${value}`).join("\n") : "  - none";
  return [
    `Distinct failing executions recorded: ${detection.failureCount}`,
    "",
    "Commits where it failed:", list(commits("failing")),
    "Commits where it passed or did not fail:", list(commits("passing")),
    ...(commits("base").length > 0 ? ["Base-branch commits where it failed too:", list(commits("base"))] : []),
    "",
    "Executions that failed:", list(runs(["failing", "base"])),
    "Executions where it passed or did not fail:", list(runs(["passing"])),
    "",
    "Observed error:",
    "```", boundedError(latest?.error ?? null), "```",
  ].join("\n");
}

function issueBody(detection: FlakyDetection, tracking: FlakyTracking, previous: string | null): string {
  const test = detection.test!;
  const lines = [
    `Conveyor found that the test \`${displayFlakyTest(test)}\` is flaky: it fails and passes without a change in the code it tests. It was seen in the \`${detection.check}\` check.`,
    ...(test.file ? [`File: \`${test.file}\``] : []),
    ...(previous ? ["", `This test was reported before and its repair issue was completed (${/(\d+)$/.exec(previous) ? `#${/(\d+)$/.exec(previous)![1]} ` : ""}${previous}); it came back, so this is a new issue that links the earlier one.`] : []),
    "",
    "## Evidence",
    "",
    evidenceSection(detection),
    "",
    marker(detection.key, tracking.id),
    "",
  ].join("\n");
  const body = lines;
  return upsertManagedSection(body, "acceptance-criteria", renderAcceptanceCriteriaSection(FLAKY_CRITERIA), parseManagedSections(body).revision);
}

function evidenceComment(detection: FlakyDetection): string {
  return [`New evidence for \`${displayFlakyTest(detection.test!)}\` (\`${detection.check}\`):`, "", evidenceSection(detection)].join("\n");
}

export class FlakyIssueFiler implements FlakyIssueFiling {
  readonly #deps: FlakyIssueDeps;
  readonly #chains = new Map<string, Promise<unknown>>();

  constructor(deps: FlakyIssueDeps) {
    this.#deps = deps;
  }

  async file(repositoryId: string, testKeys: readonly string[]): Promise<void> {
    if (!ciFlakyPolicy(this.#deps.config.repositories[repositoryId]?.ci).fileIssues) return;
    for (const key of new Set(testKeys)) await this.#serial(`${repositoryId}\u0000${key}`, () => this.#fileOne(repositoryId, key));
  }

  /** Overlapping filings of one test run one after the other, so the second sees the first's issue. */
  #serial<T>(name: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#chains.get(name) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    this.#chains.set(name, settled);
    void settled.then(() => { if (this.#chains.get(name) === settled) this.#chains.delete(name); });
    return next;
  }

  async #fileOne(repositoryId: string, key: string): Promise<void> {
    const repository = this.#deps.config.repositories[repositoryId];
    const store = this.#deps.store.flakyTests();
    const detection = store.detection(repositoryId, key);
    // A check whose failing test is not known has no test to repair.
    if (!repository || !detection || detection.test === null) return;
    const source = this.#deps.source(repositoryId);
    const at = (this.#deps.clock ?? (() => new Date()))().toISOString();
    let tracking = store.tracking(repositoryId, key);
    let previous: string | null = null;
    if (tracking && tracking.issueNumber !== null) {
      const issue = await source.getIssue(repository.address, tracking.issueNumber);
      if (issue.state === "open") {
        if (detection.failureCount > tracking.reportedCount) {
          store.setReportedCount(tracking.id, detection.failureCount);
          await source.addComment(repository.address, tracking.issueNumber, evidenceComment(detection));
        }
        return;
      }
      // Closed as declined: the owner decided; only a completed repair that did not hold opens a new issue.
      if (issue.stateReason !== "completed") return;
      previous = tracking.issueUrl;
      tracking = null;
    }
    if (tracking === null) tracking = store.beginTracking(repositoryId, key, previous, at);
    else previous = tracking.previousUrl;
    // The source may have accepted an earlier attempt that Conveyor did not get to note: look before creating.
    const existing = (await source.listIssues(repository.address)).find((issue) => issue.state === "open" && issue.body.includes(marker(key, tracking!.id)));
    if (existing) {
      store.completeTracking(tracking.id, { number: existing.number, url: existing.url }, detection.failureCount);
      return;
    }
    const created = await this.#deps.sync.createIssue({
      repository: repositoryId,
      title: `Flaky test: ${displayFlakyTest(detection.test)}`,
      body: issueBody(detection, tracking, previous ?? tracking.previousUrl),
      idempotencyKey: `flaky:${digest(key)}:${tracking.id}`,
    });
    store.completeTracking(tracking.id, { number: created.number, url: created.url }, detection.failureCount);
    log.info("Filed a flaky-test issue", { repository: repositoryId, number: created.number, test: displayFlakyTest(detection.test) });
  }
}
