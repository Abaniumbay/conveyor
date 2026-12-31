import { describe, expect, test } from "bun:test";

import { renderDashboard } from "../../support/render-dashboard";
import { cleanFixtures, fixture } from "../../support/machines-fixture";
import { dashboardCss, quotaHeaderCss } from "../../../src/web/styles";
import type { DashboardViewModel } from "../../../src/web/types";

cleanFixtures();

describe("the machine and the worker wait as the board and the Running now cards draw them", () => {
  const long = "w".repeat(60);
  const sections = (page: string) => [
    page.slice(page.indexOf('<details class="runner-status'), page.indexOf("</details>", page.indexOf('<details class="runner-status'))),
  ];
  /** The Status page's card of one machine, from its heading to the end of its article. */
  const machineCard = (page: string, headingId: string) => {
    const start = page.lastIndexOf("<article", page.indexOf(`id="${headingId}"`));
    return start < 0 ? "" : page.slice(start, page.indexOf("</article>", start));
  };
  const rows = (section: string) => section.split("<li").slice(1).map((row) => row.split("</li>")[0]!);
  const rowOf = (section: string, number: number) => rows(section).find((row) => row.includes(`data-number="${number}"`)) ?? "";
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

  test("AC-1.3 a card escapes its machine and shows a long name in full", async () => {
    const { page, article } = await drawn({ 31: "<b>x</b>", 32: long });
    expect(article(31)).toContain("&lt;b>x&lt;/b>");
    expect(page).not.toContain("<b>x</b>");
    expect(article(32)).toContain(`<strong>${long}</strong>`);
    expect(article(29)).not.toContain("issue-machine");
  });

  test("AC-3.1 AC-3.2 AC-4.1 Running now names each entry's machine, escaped, producer and orchestration alike", async () => {
    const { page } = await drawn({ 31: "pi", 32: "<b>x</b>", 29: "coordinator" });
    for (const section of sections(page)) {
      expect(rowOf(section, 29)).toContain("#29");
      expect(rowOf(section, 29)).toContain("<strong title=\"coordinator\">coordinator</strong>");
      expect(rowOf(section, 31)).toContain("<strong title=\"pi\">pi</strong>");
      expect(rowOf(section, 32)).not.toContain("<strong title=\"pi\">pi</strong>");
      expect(rowOf(section, 29)).not.toContain("<strong title=\"pi\">pi</strong>");
      expect(rowOf(section, 32)).toContain("&lt;b>x&lt;/b>");
      expect(section).not.toContain("<b>x</b>");
    }
  });

  test("AC-3.1 AC-3.2 AC-4.1 each card of the real Running now names its own machine, and the Status page lists it under that machine", async () => {
    const t = await fixture();
    const pi = t.worker("pi"); const alpha = t.worker("alpha");
    t.running(31); t.running(32); t.running(27);
    t.lease(pi.id, 31); t.lease(alpha.id, 32);
    const issueId = t.issue(29);
    t.store.setStageState({ issueId, stageId: "refinement", status: "running", feedbackCycle: 0, configHash: t.config.hash });
    expect(t.entry(29).kind).toBe("orchestration");
    expect(t.entry(27).kind).toBe("producer");
    const page = t.html();
    const status = renderDashboard({ ...t.dashboard(), view: "status" });
    t.store.close();
    const card = (name: string) => machineCard(status, name === "coordinator" ? "status-coordinator" : `status-worker-${name === "pi" ? pi.id : alpha.id}`);
    expect(card("pi")).toContain('href="/issues/repo/31"');
    expect(card("pi")).not.toContain('href="/issues/repo/32"');
    expect(card("alpha")).toContain('href="/issues/repo/32"');
    for (const number of [27, 29]) {
      expect(card("coordinator")).toContain(`href="/issues/repo/${number}"`);
      expect(card("pi")).not.toContain(`href="/issues/repo/${number}"`);
    }
    for (const section of sections(page)) {
      expect(rowOf(section, 31)).toContain("<strong title=\"pi\">pi</strong>");
      expect(rowOf(section, 31)).not.toContain("alpha");
      expect(rowOf(section, 32)).toContain("<strong title=\"alpha\">alpha</strong>");
      expect(rowOf(section, 32)).not.toContain("<strong title=\"pi\">pi</strong>");
      for (const number of [27, 29]) {
        expect(rowOf(section, number)).toContain("<strong title=\"coordinator\">coordinator</strong>");
        expect(rowOf(section, number)).not.toContain("<strong title=\"pi\">pi</strong>");
        expect(rowOf(section, number)).not.toContain("<strong title=\"alpha\">alpha</strong>");
      }
    }
  });

  test("AC-2.1 AC-4.1 an entry with no machine shows no machine element", async () => {
    const { page } = await drawn({ 31: "pi" });
    for (const section of sections(page)) {
      const named = rows(section).filter((row) => row.includes("on <strong "));
      expect(named.length).toBeGreaterThan(0);
      expect(named.every((row) => row === rowOf(section, 31))).toBe(true);
      expect(rowOf(section, 32)).toContain("Item 32");
    }
  });
});

describe("the worker wait and the machine as the stylesheet wraps them", () => {
  const long = "w".repeat(60);
  const sections = (page: string) => [
    page.slice(page.indexOf('<details class="runner-status'), page.indexOf("</details>", page.indexOf('<details class="runner-status'))),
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
    const line = t.article(t.html(), 41)!.match(/<p class="issue-waiting worker-wait">.*?<\/p>/)?.[0] ?? "";
    expect(line).not.toContain("<img");
    expect(line).toContain(`<span>Waiting for a worker: no worker with the label &lt;img src=x onerror=1> ${"l".repeat(300)}</span>`);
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
    const machine = t.article(page, 31)!.match(/<p class="([^"]*)"[^>]*>Runs on <strong>(w+)<\/strong>/);
    const wait = t.article(page, 41)!.match(/<p class="([^"]*worker-wait[^"]*)">(.*?)<\/p>/);
    const entry = sections(page)[0]!.match(/<span class="([^"]*)"[^>]*>on <strong[^>]*>(w+)<\/strong>/);
    t.store.close();
    expect(machine?.[2]).toBe(long);
    expect(entry?.[2]).toBe(long);
    expect(wait?.[2]).toContain(reason);
    const rule = (className: string) => dashboardCss.match(new RegExp(`(?:^|[}\n])([^{}]*\\.${className}(?![\\w-])[^{}]*)\\{([^}]*)\\}`))?.[2] ?? "";
    // The Running now card keeps its machine on one line inside the card and ends a long name with an ellipsis.
    const entryRule = rule(entry![1]!.split(" ")[0]!);
    for (const declaration of ["min-width:0", "overflow:hidden", "text-overflow:ellipsis"]) expect(entryRule).toContain(declaration);
    expect(entryRule).not.toMatch(/#[0-9a-f]{3,8}\b|rgb/i);
    for (const classes of [machine![1]!, wait![1]!]) {
      // Every class the element carries that has a wrapping rule: the rule must also keep the element inside its parent.
      const wrapping = classes.split(" ").map(rule).filter((body) => body.includes("overflow-wrap"));
      expect(wrapping.length).toBeGreaterThan(0);
      for (const body of wrapping) {
        expect(body).toContain("min-width:0");
        expect(body).toContain("overflow-wrap:anywhere");
      }
      for (const name of classes.split(" ")) expect(rule(name)).not.toMatch(/#[0-9a-f]{3,8}\b|rgb/i);
    }
    expect(rule("issue-machine")).toContain("var(--steel)");
    expect(dashboardCss).toMatch(/\.issue-machine strong[^{]*\{color:var\(--ink\)/);
    expect(quotaHeaderCss).toContain(".needs-you-reason strong{color:var(--ink)");
  });
});
