import { describe, expect, test } from "bun:test";

import { renderDashboard } from "../../support/render-dashboard";
import { cleanFixtures, fixture } from "../../support/machines-fixture";
import { dashboardCss } from "../../../src/web/styles";
import type { DashboardViewModel } from "../../../src/web/types";

cleanFixtures();

describe("the machine and the worker wait as the board and Active work draw them", () => {
  const long = "w".repeat(60);
  // Active work is drawn once, in the System panel, on every screen width.
  const sections = (page: string) => [
    page.slice(page.indexOf('class="runner-status"'), page.indexOf("</section>", page.indexOf('class="runner-status"'))),
  ];
  const rows = (section: string) => section.split("<li").slice(1).map((row) => row.split("</li>")[0]!);
  const rowOf = (section: string, number: number) => rows(section).find((row) => row.includes(`/issues/repo/${number}"`)) ?? "";
  /** The real dashboard of three running items and an orchestration-only one, with the machines set by hand. */
  async function drawn(machines: Record<number, string | undefined>) {
    const t = await fixture();
    t.running(31); t.running(32);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    const board = t.dashboard();
    const set = <T extends { machine?: string | null }>(entry: T, number: number): T => ({ ...entry, machine: machines[number] ?? null });
    const model: DashboardViewModel = {
      ...board,
      stages: board.stages.map((stage) => ({ ...stage, issues: stage.issues.map((entry) => set(entry, entry.number)) })),
      activeWork: { ...board.activeWork, runs: board.activeWork.runs.map((run) => set(run, run.issueNumber)) },
    };
    const page = renderDashboard(model);
    t.store.close();
    return { page, article: (number: number) => t.article(page, number) ?? "" };
  }

  test("AC-1.3 the item page escapes its machine and shows a long name in full", async () => {
    const t = await fixture();
    t.running(31); t.running(32);
    const escaped = t.stateCard(31, "<b>x</b>");
    const named = t.stateCard(32, long);
    const coordinator = t.stateCard(32, "coordinator");
    t.store.close();
    expect(escaped).toContain("on &lt;b>x&lt;/b>");
    expect(escaped).not.toContain("<b>x</b>");
    expect(named).toContain(`on ${long}`);
    // A step on the coordinator names no machine.
    expect(coordinator).not.toContain(" on ");
  });

  test("AC-3.1 AC-3.2 AC-4.1 Active work names each entry's machine in its list, escaped, producer and orchestration alike", async () => {
    const { page } = await drawn({ 31: "pi", 32: "<b>x</b>", 29: "coordinator" });
    for (const section of sections(page)) {
      expect(rowOf(section, 29)).toContain("#29");
      expect(rowOf(section, 29)).toContain("<strong>coordinator</strong>");
      expect(rowOf(section, 31)).toContain("<strong>pi</strong>");
      expect(rowOf(section, 32)).not.toContain("<strong>pi</strong>");
      expect(rowOf(section, 29)).not.toContain("<strong>pi</strong>");
      expect(rowOf(section, 32)).toContain("&lt;b>x&lt;/b>");
      expect(section).not.toContain("<b>x</b>");
    }
  });

  test("AC-3.1 AC-3.2 AC-4.1 each row of the real Active work names its own machine", async () => {
    const t = await fixture();
    const pi = t.worker("pi"); const alpha = t.worker("alpha");
    t.running(31); t.running(32); t.running(27);
    t.lease(pi.id, 31); t.lease(alpha.id, 32);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    expect(t.entry(29).kind).toBe("orchestration");
    expect(t.entry(27).kind).toBe("producer");
    const page = t.html();
    t.store.close();
    for (const section of sections(page)) {
      expect(rowOf(section, 31)).toContain("<strong>pi</strong>");
      expect(rowOf(section, 31)).not.toContain("alpha");
      expect(rowOf(section, 32)).toContain("<strong>alpha</strong>");
      expect(rowOf(section, 32)).not.toContain("<strong>pi</strong>");
      for (const number of [27, 29]) {
        expect(rowOf(section, number)).toContain("<strong>coordinator</strong>");
        expect(rowOf(section, number)).not.toContain("<strong>pi</strong>");
        expect(rowOf(section, number)).not.toContain("<strong>alpha</strong>");
      }
    }
  });

  test("AC-2.1 AC-4.1 an entry with no machine shows no machine element", async () => {
    const { page } = await drawn({ 31: "pi" });
    for (const section of sections(page)) {
      const named = rows(section).filter((row) => row.includes("active-work-machine"));
      expect(named.length).toBeGreaterThan(0);
      expect(named.every((row) => row === rowOf(section, 31))).toBe(true);
      expect(rowOf(section, 32)).toContain("Item 32");
    }
  });
});

describe("the worker wait and the machine as the stylesheet wraps them", () => {
  const long = "w".repeat(60);
  // Active work is drawn once, in the System panel, on every screen width.
  const sections = (page: string) => [
    page.slice(page.indexOf('class="runner-status"'), page.indexOf("</section>", page.indexOf('class="runner-status"'))),
  ];

  test("AC-7.3 a wait reason with markup or a long label is escaped inside the waiting line", async () => {
    const t = await fixture();
    const issueId = t.issue(41);
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    const reason = `Waiting for a worker: no worker with the label <img src=x onerror=1> ${"l".repeat(300)}`;
    const wakeAt = new Date(Date.now() + 3_600_000).toISOString();
    const { record } = journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "runScript" });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, message: reason, waitFor: { topics: ["workers"], kind: "default" } }, epoch);
    journal.saveCursor({ issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId: "runScript", state: "pending", feedback: null, pendingSince: "2026-12-20T02:00:00.000Z", wakeAt, deadlineAt: null }, epoch);
    const chip = t.article(t.liveBoard(), 41) ?? "";
    const card = t.stateCard(41);
    // The chip holds the whole reason in its title and accessible name; the item page says it in full.
    expect(chip).not.toContain("<img");
    expect(chip).toContain(`no worker with the label &lt;img src=x onerror=1> ${"l".repeat(300)}`);
    expect(card).not.toContain("<img");
    expect(card).toContain("Waiting for a worker</h3>");
    expect(card).toContain(`no worker with the label &lt;img src=x onerror=1> ${"l".repeat(300)}`);
    t.store.close();
  });

  test("AC-8.1 the machine and the worker wait, as drawn with long names, use wrapping rules with theme colours only", async () => {
    const t = await fixture();
    const worker = t.worker(long);
    t.running(31);
    t.lease(worker.id, 31);
    const reason = `no worker with the label ${"l".repeat(300)}`;
    const issueId = t.issue(41);
    const journal = t.store.executions();
    const epoch = journal.stageEpoch(issueId);
    const wakeAt = new Date(Date.now() + 3_600_000).toISOString();
    const { record } = journal.planExecution({ itemId: issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "runScript" });
    journal.markPending(record.id, { wakeAt, deadlineAt: null, message: `Waiting for a worker: ${reason}`, waitFor: { topics: ["workers"], kind: "default" } }, epoch);
    journal.saveCursor({ issueId, stage: "refinement", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions", taskInstanceId: "runScript", state: "pending", feedback: null, pendingSince: "2026-12-20T02:00:00.000Z", wakeAt, deadlineAt: null }, epoch);
    const page = t.html();
    const machine = t.stateCard(31).match(/<p class="([^"]*)">.*? on (w+)<\/p>/);
    const wait = t.stateCard(41);
    const entry = sections(page)[0]!.match(/<span class="([^"]*)"[^>]*>on <strong>(w+)<\/strong>/);
    t.store.close();
    expect(machine?.[2]).toBe(long);
    expect(entry?.[2]).toBe(long);
    expect(wait).toContain(`<p>${reason}</p>`);
    const rule = (className: string) => dashboardCss.match(new RegExp(`(?:^|[}\n])([^{}]*\\.${className}(?![\\w-])[^{}]*)\\{([^}]*)\\}`))?.[2] ?? "";
    // Every rule whose selector names the class: an element's wrapping may come from any of them.
    const rules = (className: string) => [...dashboardCss.matchAll(new RegExp(`(?:^|[}\n])([^{}]*\\.${className}(?![\\w-])[^{}]*)\\{([^}]*)\\}`, "g"))].map((match) => match[2] ?? "");
    for (const classes of [machine![1]!, entry![1]!]) {
      // Every class the element carries that has a wrapping rule: the rule must also keep the element inside its parent.
      const wrapping = classes.split(" ").flatMap(rules).filter((body) => body.includes("overflow-wrap"));
      expect(wrapping.length).toBeGreaterThan(0);
      for (const body of wrapping) {
        expect(body).toContain("min-width:0");
        expect(body).toContain("overflow-wrap:anywhere");
      }
      for (const name of classes.split(" ")) expect(rules(name).join("")).not.toMatch(/#[0-9a-f]{3,8}\b|rgb/i);
    }
    // The wait's line wraps inside the state card, whose single column may shrink.
    expect(rule("state-card-main p")).toContain("overflow-wrap:anywhere");
    expect(rule("state-card")).toContain("grid-template-columns:minmax(0,1fr)");
    expect(rule("active-work-machine strong")).toContain("color:var(--ink)");
  });
});
