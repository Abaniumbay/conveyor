import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import type { ConveyorConfig } from "../../src/config/load";
import { fallbackSentence, type RecordedExplanation } from "../../src/core/stop-explanation";
import { ConveyorStore } from "../../src/db/store";
import { dashboardViews } from "../support/dashboard";
import { renderDashboard } from "../support/render-dashboard";
import { UNDO_STOP_EXPLANATIONS } from "../support/schema-rollback";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const LONG_FIRST_LINE = `Required check failed: ${"x".repeat(400)}`;
const REASON = `${LONG_FIRST_LINE}\nsecond line of the log\n\nFirst failure: https://example.com/pull/1`;

/** The valid explanation every case starts from. */
const V: RecordedExplanation = {
  whatHappened: "The builder stopped before finishing the review comments.",
  cause: "The build ran out of memory.",
  certainty: "likely",
  holdsUp: "Nothing finished is at risk.",
  whoActs: "You: pick an option below.",
  options: [
    { label: "Run it again", kind: "retry-now", recommended: true, recommendedReason: "The memory limit was only hit once.", cost: "Uses another agent run." },
    { label: "Pause the item", kind: "pause", recommended: false, cost: "Nothing moves until you resume it." },
  ],
};

async function world(options: { root?: string; seed?: boolean } = {}) {
  const root = options.root ?? await mkdtemp(path.join(tmpdir(), "conveyor-stop-explanation-dashboard-"));
  if (!options.root) directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  const config = {
    hash: "h", root,
    settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
    labels: {
      enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
      states: { done: "conveyor:done", "needs-intervention": "conveyor:needs-intervention" },
      metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
    },
    pipelines: { default: { stages: ["implementation", "review"].map((id) => ({ id, run: { type: "agent", agent: "worker" }, actions: [], exitGate: [], concurrency: 1 })) } },
    repositories: { repo: { source: "github", address: "owner/my-app", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
    agents: {},
  } as unknown as ConveyorConfig;
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  let numbers = 0;
  let sequence = 0;
  const add = (id: string, title: string, state: string, stage = "implementation", sourceState: "open" | "closed" = "open") => {
    store.upsertIssue({
      id, repositoryId: "repo", sourceNumber: ++numbers, sourceUrl: `https://example.com/${numbers}`, title, body: "",
      sourceState, labels: ["conveyor", `conveyor:${stage}`], sourceUpdatedAt: "2026-11-04T10:00:00Z",
    });
    store.activateEnrollment(id);
    store.setIssueProjection(id, { stage, state, warning: null });
  };
  const transition = (issueId: string, kind: string, reason: string | null, stage = "implementation") => {
    const id = `t${String(++sequence).padStart(4, "0")}`;
    store.beginStageTransition({ id, issueId, fromStage: stage, toStage: stage, kind, sourceMutationId: null, detail: { reason, requiredFixes: [], resultStatus: null } });
    store.completeStageTransition(id);
    return id;
  };
  const service = new ConveyorService(config, store, {} as never);
  const views = dashboardViews(service);
  /** The item's details dialog, rendered over the dashboard: only the dialog's text. */
  const page = (issueId: string) => {
    const html = renderDashboard({ ...views.dashboard("csrf"), selectedIssue: views.issueDetails("csrf", issueId)! });
    return html.slice(html.indexOf("data-selected-issue"));
  };
  const needsYou = (html: string) => { const start = html.indexOf('<section class="needs-you"'); return html.slice(start, html.indexOf("</section>", start)); };
  if (options.seed !== false) add("item", "Stopped item", "needs-intervention");
  return { service, store, add, transition, views, page, needsYou, root };
}

/** The part of the page about one option. */
/** An option's choice in the state card, with the paragraph of what it does that shows while it is chosen. */
const optionBlock = (html: string, label: string) => {
  const choice = html.split("data-stop-option=").slice(1).map((block) => block.slice(0, block.indexOf("</label>"))).find((block) => block.includes(`<strong>${label}</strong>`)) ?? "";
  const id = choice.match(/^"([^"]+)"/)?.[1] ?? "";
  return choice + (html.match(new RegExp(`<p[^>]*data-stop-option-detail="${id}"[^>]*>[\\s\\S]*?</p>`))?.[0] ?? "");
};

describe("a stop's explanation on the dashboard", () => {
  test("AC-1.1: the details show every part and every option, the recommended one marked with its reason", async () => {
    const { store, add, transition, page } = await world();
    add("b", "Build search UI", "active");
    add("c", "Add export", "active");
    store.replaceRelationships("b", null, ["item"]);
    store.replaceRelationships("c", null, ["item"]);
    const stopId = transition("item", "stopped", REASON);
    store.stopExplanations().record("item", stopId, V);
    const html = page("item");
    for (const text of [V.whatHappened, V.cause, "The Operator says this is likely", "Build search UI", "Add export", V.holdsUp, V.whoActs, "Run it again", "Pause the item",
      "Uses another agent run.", "Nothing moves until you resume it.", "Runs the implementation stage again", "Pauses the item and keeps its branch"]) {
      expect(html).toContain(text);
    }
    const run = optionBlock(html, "Run it again");
    expect(run).toContain("data-stop-recommended");
    expect(run).toContain("The memory limit was only hit once.");
    expect(optionBlock(html, "Pause the item")).not.toContain("data-stop-recommended");
    store.close();
  });

  test("AC-1.2: each of the four stopped states shows its own explanation and no other", async () => {
    const { store, add, transition, page } = await world();
    const states = ["blocked", "error", "needs-intervention", "rejected"];
    for (const state of states) {
      add(`i-${state}`, `Item ${state}`, state);
      const stopId = transition(`i-${state}`, "stopped", `reason ${state}`);
      store.stopExplanations().record(`i-${state}`, stopId, { ...V, whatHappened: `Sentence for ${state}.`, options: V.options.map((option) => ({ ...option, label: `${option.label} ${state}` })) });
    }
    for (const state of states) {
      const html = page(`i-${state}`);
      expect(html).toContain(`Sentence for ${state}.`);
      expect(html).toContain(`Run it again ${state}`);
      for (const other of states.filter((candidate) => candidate !== state)) expect(html).not.toContain(`Sentence for ${other}.`);
    }
    store.close();
  });

  test("AC-1.3: an explanation of an earlier stop is not shown after the item resumed and stopped again", async () => {
    const { store, transition, page } = await world();
    const first = transition("item", "stopped", "old");
    store.stopExplanations().record("item", first, V);
    transition("item", "resumed", null);
    transition("item", "stopped", "new");
    const html = page("item");
    expect(html).not.toContain(V.whatHappened);
    expect(html).not.toContain("Run it again");
    expect(html).toContain(fallbackSentence("needs-intervention"));
    store.close();
  });

  test("AC-2.1 and AC-9.1: Needs you shows the sentence, not the reason; View full result still opens the whole reason", async () => {
    const { store, add, transition, views, page, needsYou } = await world();
    const stopId = transition("item", "stopped", REASON);
    store.stopExplanations().record("item", stopId, V);
    add("plain", "Plain stop", "blocked");
    transition("plain", "stopped", "Other reason first line\nsecond");
    const model = views.dashboard("csrf");
    const cards = model.needsYou;
    const first = cards.find((card) => card.id === "item")!;
    const second = cards.find((card) => card.id === "plain")!;
    expect(first.stopExplanation?.whatHappened).toBe(V.whatHappened);
    expect(first.reason).toBe(REASON);
    const fullList = needsYou(renderDashboard(model));
    // The card text is the sentence; the technical reason is only in the dialog its "View full result" button opens.
    const list = fullList.replace(/<dialog[\s\S]*?<\/dialog>/g, "");
    expect(list).toContain(V.whatHappened);
    expect(list).not.toContain("Required check failed");
    expect(list).toContain(fallbackSentence("blocked"));
    expect(list).not.toContain("Other reason first line");
    for (const [id, last] of [["item", "second line of the log"], ["plain", "second"]] as const) {
      const target = `needs-you-result-${id}`;
      expect(fullList).toContain(`data-full-result-open="${target}"`);
      const dialog = fullList.slice(fullList.indexOf(`<dialog class="full-result" id="${target}"`));
      expect(dialog.slice(0, dialog.indexOf("</dialog>"))).toContain(last);
    }
    expect(fullList.slice(fullList.indexOf('id="needs-you-result-item"'))).toContain(LONG_FIRST_LINE);
    for (const id of ["item", "plain"]) {
      const html = page(id);
      expect(html).toContain("data-full-result-open");
      const dialog = html.slice(html.indexOf('<dialog class="full-result"'));
      expect(dialog).toContain(id === "item" ? "second line of the log" : "second");
    }
    expect(page("item").slice(page("item").indexOf('<dialog class="full-result"'))).toContain(LONG_FIRST_LINE);
    store.close();
  });

  test("AC-24.1: every option's action text is written by Conveyor from its kind and parameters", async () => {
    const { store, add, transition, views } = await world();
    add("r", "Review stop", "blocked", "review");
    const stopId = transition("r", "stopped", "red", "review");
    store.stopExplanations().record("r", stopId, {
      ...V,
      options: [
        V.options[0]!,
        { label: "Wait", kind: "retry-later", delayMinutes: 90, recommended: false, cost: "Slower." },
        { label: "Go back", kind: "return", stage: "implementation", recommended: false, cost: "Redoes work." },
        V.options[1]!,
      ],
    });
    const actions = views.issueDetails("csrf", "r")!.stopExplanation!.options.map((option) => option.action);
    expect(new Set(actions).size).toBe(4);
    expect(actions[0]).toContain("review stage");
    expect(actions[1]).toContain("90 minutes");
    expect(actions[2]).toContain("implementation");
    expect(actions[3]).toContain("Pauses the item");
    expect(actions[3]).toContain("keeps");
    store.close();
  });

  test("AC-28.1: an unknown cause is shown as not known, and the Operator's guess is not presented as the cause", async () => {
    const { store, transition, page } = await world();
    const stopId = transition("item", "stopped", REASON);
    store.stopExplanations().record("item", stopId, { ...V, certainty: "unknown", cause: "Perhaps the disk." });
    const html = page("item");
    expect(html).toContain("not known");
    expect(html).not.toContain("Perhaps the disk.");
    store.close();
  });

  test("AC-29.2: certain, likely and unknown are shown differently", async () => {
    const { store, views, transition, page } = await world();
    const stopId = transition("item", "stopped", REASON);
    const whys = new Set<string>();
    const pages = new Set<string>();
    for (const certainty of ["certain", "likely", "unknown"] as const) {
      store.stopExplanations().record("item", stopId, { ...V, certainty });
      expect(store.stopExplanations().get("item", stopId)?.certainty).toBe(certainty);
      const why = views.issueDetails("csrf", "item")!.stopExplanation!.why;
      whys.add(why);
      // The words of the why part are on the rendered page, and each certainty reads differently.
      expect(page("item")).toContain(why);
      pages.add(why);
    }
    expect(whys.size).toBe(3);
    expect(pages.size).toBe(3);
    store.close();
  });

  test("AC-30.1: what it holds up lists the open dependents by title from the recorded dependencies, not the Operator's text", async () => {
    const { store, add, transition, views, page } = await world();
    add("b", "Build search UI", "active");
    add("c", "Add export", "active");
    add("d", "Old work", "done", "implementation", "closed");
    for (const id of ["b", "c", "d"]) store.replaceRelationships(id, null, ["item"]);
    const stopId = transition("item", "stopped", REASON);
    store.stopExplanations().record("item", stopId, V);
    const holds = views.issueDetails("csrf", "item")!.stopExplanation!.holdsUp;
    expect(holds.waiting).toEqual(["Build search UI", "Add export"]);
    const html = page("item");
    expect(html).toContain("Build search UI");
    expect(html).toContain("Add export");
    expect(html).not.toContain("Old work");
    expect(html).not.toContain("Imaginary");
    store.close();
  });

  test("AC-30.2: the list is read when shown, not frozen when recorded", async () => {
    const { store, add, transition, views } = await world();
    const stopId = transition("item", "stopped", REASON);
    store.stopExplanations().record("item", stopId, V);
    expect(views.issueDetails("csrf", "item")!.stopExplanation!.holdsUp.waiting).toEqual([]);
    add("b", "Build search UI", "active");
    store.replaceRelationships("b", null, ["item"]);
    expect(views.issueDetails("csrf", "item")!.stopExplanation!.holdsUp.waiting).toEqual(["Build search UI"]);
    store.close();
  });

  test("AC-31.1: with no open dependent it says nothing waits, also when the only dependent is closed", async () => {
    const { store, add, transition, page } = await world();
    const stopId = transition("item", "stopped", REASON);
    store.stopExplanations().record("item", stopId, V);
    expect(page("item")).toContain("Nothing waits");
    add("d", "Old work", "done", "implementation", "closed");
    store.replaceRelationships("d", null, ["item"]);
    expect(page("item")).toContain("Nothing waits");
    store.close();
  });

  test("AC-35.1: the fallback sentence is fixed, differs for the four states and never repeats the reason", async () => {
    const { store, add, transition, views } = await world();
    const states = ["blocked", "error", "needs-intervention", "rejected"];
    const sentences: string[] = [];
    for (const state of states) {
      add(`i-${state}`, `Item ${state}`, state);
      transition(`i-${state}`, "stopped", `reason ${state} 09b909bf3c AC-3 workspace.pushed`);
      const sentence = views.issueDetails("csrf", `i-${state}`)!.stopExplanation!.whatHappened;
      expect(views.issueDetails("csrf", `i-${state}`)!.stopExplanation!.whatHappened).toBe(sentence);
      sentences.push(sentence);
      expect(sentence).not.toMatch(/reason|09b909bf3c|AC-\d|workspace\.pushed/);
    }
    expect(new Set(sentences).size).toBe(4);
    expect(sentences.every((sentence) => sentence.length > 0)).toBe(true);
    store.close();
  });

  test("AC-36.1: the fallback says the cause is not known and points to the technical reason", async () => {
    const { store, transition, page, views } = await world();
    transition("item", "stopped", REASON);
    expect(views.issueDetails("csrf", "item")!.stopExplanation!.source).toBe("fallback");
    const html = page("item");
    expect(html).toContain("not known");
    expect(html).toContain("technical reason");
    store.close();
  });

  test("AC-37.1: an item that stopped before the upgrade shows the fallback, not the old summary", async () => {
    const first = await world();
    first.transition("item", "stopped", REASON);
    const old = first.store.sqlite();
    old.exec("INSERT INTO item_stop_summaries(issue_id, stop_id, summary, recorded_at) VALUES ('item', 't0001', 'The old one-sentence summary.', '2026-11-01T00:00:00Z')");
    // Return the database to the shape of the previous schema version, so reopening runs the migration.
    old.exec(UNDO_STOP_EXPLANATIONS);
    first.store.close();
    // Reopened without seeding anything: the stopped item is the one the previous version stored.
    const second = await world({ root: first.root, seed: false });
    expect(second.store.schemaVersion()).toBe(79);
    expect(second.store.getIssue("item")).toMatchObject({ projectedState: "needs-intervention" });
    const view = second.views.issueDetails("csrf", "item")!.stopExplanation!;
    expect(view.source).toBe("fallback");
    expect(view.whatHappened).toBe(fallbackSentence("needs-intervention"));
    expect(view.options.map((option) => option.kind)).toEqual(["retry-now", "pause"]);
    expect(second.page("item")).not.toContain("The old one-sentence summary.");
    second.store.close();
  });
});

describe("stop explanation documentation", () => {
  test("SPEC.md and docs/dashboard.md describe the explanation, its fallback and Full result", async () => {
    for (const file of ["SPEC.md", "docs/dashboard.md"]) {
      const text = await Bun.file(path.join(import.meta.dir, "..", "..", file)).text();
      expect(text).toContain("**Full result**");
      expect(text).toContain("explanation");
      expect(text).toContain("fallback");
      expect(text).toContain("Operator");
    }
  });
});
