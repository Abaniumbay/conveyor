// Repair issues for flaky tests: one standalone issue per flaky test in the repository where it failed, enrolled like any other
// issue, carrying the evidence and criteria that ask for the cause to be removed. A test that already has an open issue gets new
// evidence as a comment; one that comes back after its repair issue was completed gets a new issue that links the old one.
// Conveyor never closes an issue. The write is planned first (a tracking row) and the source observed before it is repeated, so
// a crash between the source accepting the issue and Conveyor noting it never produces a second issue.

import { createHash } from "node:crypto";

import type { ConveyorConfig } from "../config/load";
import { displayFlakyTest, type FlakyDetection, type FlakyEvidence, type FlakyTests, type FlakyTracking } from "../db/flaky";
import { log, Redactor } from "../log/logger";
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
  source: (repositoryId: string) => Pick<ItemReader, "getIssue"> & Pick<IssueSourceAdapter, "listIssues"> & Pick<ItemComments, "addComment"> & {
    /** Whether the issue already carries a comment with the marker; lets a lost response be told from a refused write. */
    hasCommentWithMarker?: (address: string, issueNumber: number, marker: string) => Promise<boolean>;
  };
  clock?: () => Date;
}

const digest = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const marker = (key: string, trackingId: number) => `<!-- conveyor:flaky-test:${digest(key)}:${trackingId} -->`;

const LIST_ITEMS = 10;
const BODY_CHARS = 60_000;
const redactor = new Redactor();

/** Report text published as literal text: credentials removed, comment delimiters broken so it cannot forge managed markers, inside a fence it cannot close. */
function literalBlock(text: string): string[] {
  const safe = redactor.text(text).replace(/<!--/g, "<!\u200b--").replace(/-->/g, "-\u200b->").replace(/conveyor:/gi, "conveyor\u200b:");
  const fence = "`".repeat(Math.max(3, ...[...safe.matchAll(/`+/g)].map((run) => run[0].length + 1)));
  return [fence, safe, fence];
}

/** A name or reference inside a line of Markdown: one line, no backticks, no markup that starts a comment. */
const inline = (text: string) => redactor.text(text).replace(/[\r\n`]+/g, " ").replace(/<!--/g, "<!\u200b--").replace(/conveyor:/gi, "conveyor\u200b:").slice(0, 300);

function boundedError(error: string | null): string {
  if (!error?.trim()) return "(the report gave no error text)";
  return error.length > ERROR_CHARS ? `${error.slice(0, ERROR_CHARS)}\n[Error text truncated by Conveyor.]` : error;
}

const failingKeys = (detection: FlakyDetection) => [...new Set(detection.evidence.filter((item) => item.role === "failing" || item.role === "base").map((item) => item.executionKey))];

const unique = (values: Array<string | null>) => [...new Set(values.filter((value): value is string => value !== null && value !== ""))];

function evidenceSection(detection: FlakyDetection): string {
  const failing = detection.evidence.filter((item) => item.role === "failing" || item.role === "base");
  const latest = [...failing].reverse().find((item) => item.error) ?? failing.at(-1);
  const commits = (role: FlakyEvidence["role"]) => unique(detection.evidence.filter((item) => item.role === role).map((item) => item.commit));
  const runs = (roles: FlakyEvidence["role"][]) => unique(detection.evidence.filter((item) => roles.includes(item.role)).map((item) => item.runRef));
  const list = (values: string[]) => values.length > 0
    ? [...values.slice(-LIST_ITEMS).map((value) => `  - ${inline(value)}`), ...(values.length > LIST_ITEMS ? [`  - and ${values.length - LIST_ITEMS} earlier ones`] : [])].join("\n")
    : "  - none";
  return [
    `Distinct failing executions recorded: ${detection.failureCount}`,
    "",
    "Commits where it failed:", list(commits("failing")),
    "Commits where it passed or did not fail:", list(unique([...commits("passing"), ...commits("absent")])),
    ...(commits("base").length > 0 ? ["Base-branch commits where it failed too:", list(commits("base"))] : []),
    "",
    "Executions that failed:", list(runs(["failing", "base"])),
    "Executions where it passed or did not fail:", list(runs(["passing", "absent"])),
    "",
    "Observed error:",
    ...literalBlock(boundedError(latest?.error ?? null)),
  ].join("\n");
}

function issueBody(detection: FlakyDetection, tracking: FlakyTracking, previous: string | null): string {
  const test = detection.test!;
  const lines = [
    `Conveyor found that the test \`${inline(displayFlakyTest(test))}\` is flaky: it fails and passes without a change in the code it tests. It was seen in the \`${inline(detection.check)}\` check.`,
    ...(test.file ? [`File: \`${inline(test.file)}\``] : []),
    ...(previous ? ["", `This test was reported before and its repair issue was completed (${/(\d+)$/.exec(previous) ? `#${/(\d+)$/.exec(previous)![1]} ` : ""}${previous}); it came back, so this is a new issue that links the earlier one.`] : []),
    "",
    "## Evidence",
    "",
    evidenceSection(detection),
    "",
    marker(detection.key, tracking.id),
    "",
  ].join("\n");
  const body = lines.length > BODY_CHARS ? `${lines.slice(0, BODY_CHARS)}\n[Evidence truncated by Conveyor.]\n${marker(detection.key, tracking.id)}\n` : lines;
  return upsertManagedSection(body, "acceptance-criteria", renderAcceptanceCriteriaSection(FLAKY_CRITERIA), parseManagedSections(body).revision);
}

function evidenceComment(detection: FlakyDetection): string {
  const text = [`New evidence for \`${inline(displayFlakyTest(detection.test!))}\` (\`${inline(detection.check)}\`):`, "", evidenceSection(detection)].join("\n");
  return text.length > BODY_CHARS ? `${text.slice(0, BODY_CHARS)}\n[Evidence truncated by Conveyor.]` : text;
}

export class FlakyIssueFiler implements FlakyIssueFiling {
  readonly #deps: FlakyIssueDeps;
  readonly #chains = new Map<string, Promise<unknown>>();

  constructor(deps: FlakyIssueDeps) {
    this.#deps = deps;
  }

  async file(repositoryId: string, testKeys: readonly string[]): Promise<void> {
    if (!ciFlakyPolicy(this.#deps.config.repositories[repositoryId]?.ci).fileIssues) return;
    let failure: unknown;
    // One test's failed filing does not hold up the others; the first error is raised once all were tried.
    for (const key of new Set(testKeys)) {
      try { await this.#serial(`${repositoryId}\u0000${key}`, () => this.#fileOne(repositoryId, key)); }
      catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  }

  /** Files whatever is still owed for every detection of every repository: a filing that failed when its gate moved on is finished here. */
  async resume(): Promise<void> {
    for (const repositoryId of Object.keys(this.#deps.config.repositories)) {
      if (!ciFlakyPolicy(this.#deps.config.repositories[repositoryId]?.ci).fileIssues) continue;
      const keys = this.#deps.store.flakyTests().detections(repositoryId).filter((detection) => detection.test !== null).map((detection) => detection.key);
      try { await this.file(repositoryId, keys); }
      catch (error) { log.warn("Resuming flaky-test issue filing failed", { repository: repositoryId }, error); }
    }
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

  /** Tells an issue already filed for the test what is new: "done" when that settles it, or the URL of the completed repair issue that did not hold. */
  async #tellTracked({ address, source, detection, tracking, failing }: { address: string; source: ReturnType<FlakyIssueDeps["source"]>; detection: FlakyDetection; tracking: FlakyTracking; failing: string[] }): Promise<"done" | { previous: string | null }> {
    const store = this.#deps.store.flakyTests();
    const unreported = failing.filter((entry) => !tracking.reportedKeys.includes(entry));
    // Nothing new and nothing half done: the source is not asked.
    if (unreported.length === 0 && tracking.pendingKeys === null) return "done";
    const issue = await source.getIssue(address, tracking.issueNumber!);
    if (issue.state === "open") {
      // An earlier attempt that did not complete is repeated with the evidence it set out to tell.
      const keys = tracking.pendingKeys ?? unreported;
      store.beginReport(tracking.id, keys);
      // The source may have saved that comment and lost the response: look for its marker before writing it again.
      const mark = `<!-- conveyor:flaky-evidence:${digest(`${tracking.id}:${[...keys].sort().join(",")}`)} -->`;
      const told = typeof source.hasCommentWithMarker === "function" && await source.hasCommentWithMarker(address, tracking.issueNumber!, mark);
      if (!told) await source.addComment(address, tracking.issueNumber!, `${mark}\n${evidenceComment(detection)}`);
      store.confirmPending(tracking.id);
      return "done";
    }
    // Closed as declined: the owner decided; only a completed repair that did not hold, shown by a failing execution
    // it was never told about, opens a new issue. The old snapshot replayed changes nothing.
    if (issue.stateReason !== "completed") return "done";
    // Only a failure after the repair was completed is a recurrence; evidence that merely reached Conveyor late is not.
    const completed = Date.parse(issue.closedAt ?? issue.updatedAt);
    const after = unreported.filter((entry) => detection.evidence.some((item) => item.executionKey === entry && (Number.isNaN(completed) || Date.parse(item.at) > completed)));
    if (after.length === 0) {
      store.beginReport(tracking.id, unreported);
      store.confirmPending(tracking.id);
      return "done";
    }
    return { previous: tracking.issueUrl };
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
    const failing = failingKeys(detection);
    let previous: string | null = null;
    if (tracking && tracking.issueNumber !== null) {
      const outcome = await this.#tellTracked({ address: repository.address, source, detection, tracking, failing });
      if (outcome === "done") return;
      previous = outcome.previous;
      tracking = null;
    }
    if (tracking === null) tracking = store.beginTracking(repositoryId, key, previous, failing, at);
    else previous = tracking.previousUrl;
    // The source may have accepted an earlier attempt that Conveyor did not get to note: look before creating.
    const existing = (await source.listIssues(repository.address)).find((issue) => issue.state === "open" && issue.body.includes(marker(key, tracking!.id)));
    if (existing) {
      // What that attempt carried is what was submitted with its intent; later evidence is told to the issue on a later pass.
      store.confirmPending(tracking.id, { number: existing.number, url: existing.url });
      return;
    }
    const created = await this.#deps.sync.createIssue({
      repository: repositoryId,
      title: `Flaky test: ${inline(displayFlakyTest(detection.test))}`,
      body: issueBody(detection, tracking, previous ?? tracking.previousUrl),
      idempotencyKey: `flaky:${digest(key)}:${tracking.id}`,
    });
    store.confirmPending(tracking.id, { number: created.number, url: created.url });
    log.info("Filed a flaky-test issue", { repository: repositoryId, number: created.number, test: displayFlakyTest(detection.test) });
  }
}
