// The Reports page's delivery figures through the web handler: the view data with chosen dates, the drill-down, and the
// correction of a stop's cause by a superuser, over a real store and the real report builder.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildDrilldown } from "../../src/app/delivery-report";
import { buildReport } from "../../src/app/reports";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import type { ReportPeriod } from "../../src/web/types";
import { withCommands } from "../support/web-commands";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const NOW = new Date("2026-12-26T12:00:00.000Z");
const config = {
  settings: { stopFreeTarget: 90 },
  repositories: { alpha: { pipeline: "p" }, beta: { pipeline: "p" } },
  pipelines: { p: { stages: [{ id: "implementation" }] } },
} as unknown as ConveyorConfig;

type Account = { id: string; username: string; role: "superuser" | "user"; avatar: string; sessionVersion: number; passwordHash: string };

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-web-delivery-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  for (const id of ["alpha", "beta"]) store.upsertRepository({ id, configName: id, source: "github", address: `o/${id}`, folder: "/f", configHash: "h" });
  let number = 0;
  const item = (id: string, repository: string, mergedAt: string | null) => {
    number += 1;
    store.upsertIssue({ id, repositoryId: repository, sourceNumber: number, sourceUrl: `https://x/${number}`, title: `Item ${number}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    store.sqlite().query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES (?, ?, 1, 'active', '2026-12-01T00:00:00.000Z')").run(`e-${id}`, id);
    store.sqlite().query("DELETE FROM events WHERE issue_id = ?").run(id);
    if (mergedAt) store.sqlite().query("INSERT INTO pull_requests(id, enrollment_id, source_number, url, state, merged_at, updated_at) VALUES (?, ?, 1, 'u', 'merged', ?, ?)").run(`pr-${id}`, `e-${id}`, mergedAt, mergedAt);
  };
  const stop = (issueId: string, cause: string | null, at: string) => {
    const id = `stop-${issueId}-${at}`;
    store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind, cause) VALUES (?, ?, 'implementation', 'implementation', 'completed', ?, ?, 'stopped', ?)").run(id, issueId, at, at, cause);
    return id;
  };
  const admin: Account = { id: "admin-id", username: "admin", role: "superuser", avatar: "🐼", sessionVersion: 1, passwordHash: hashPassword("admin password", { salt: "0123456789abcdef" }) };
  const reader: Account = { id: "reader-id", username: "reader", role: "user", avatar: "🦊", sessionVersion: 1, passwordHash: hashPassword("reader password", { salt: "abcdef0123456789" }) };
  const accounts = new Map([[admin.id, admin], [reader.id, reader]]);
  const auth = createWebAuth({
    passwordHash: undefined, sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
    accountById: (id) => accounts.get(id) ?? null,
    accountByUsername: (username) => [...accounts.values()].find((account) => account.username === username) ?? null,
  });
  const scope = (range: { from: string; to: string } | null, period: ReportPeriod) => (range ? { kind: "dates" as const, ...range } : { kind: "period" as const, period });
  const { dependencies, events } = withCommands({
    auth, username: "admin", isReady: () => true, webhookPath: "/hooks/custom", maxBodyBytes: 4_096,
    getReport: ({ period, repository, range }: { period: ReportPeriod; repository: string | null; range: { from: string; to: string } | null }) =>
      repository !== null && !config.repositories[repository] ? null : buildReport({ store, config, period, repository, range, now: NOW }),
    getReportDrilldown: ({ period, repository, range, figure, value }: { period: ReportPeriod; repository: string | null; range: { from: string; to: string } | null; figure: string; value: string | null }) =>
      repository !== null && !config.repositories[repository] ? null : buildDrilldown({ store, config, repository, now: NOW, scope: scope(range, period) }, figure, value),
    correctStopCause: (input: { issueId: string; stopId: string; cause: string }) => ({ changed: store.correctStopCause(input) }),
  });
  const handler = createWebHandler(dependencies as never);
  const cookie = (account: Account) => auth.createSession(account)!.cookie.split(";", 1)[0]!;
  const get = (url: string, as: Account | null = reader) => handler(new Request(`http://localhost${url}`, { headers: as ? { cookie: cookie(as) } : {} }));
  const post = (url: string, fields: Record<string, string>, as: Account | null, csrf = true) => {
    const session = as ? cookie(as) : null;
    const token = session ? auth.getSession(session)!.csrfToken : "";
    return handler(new Request(`http://localhost${url}`, {
      method: "POST",
      headers: { ...(session ? { cookie: session } : {}), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...fields, ...(csrf ? { csrf: token } : {}) }),
    }));
  };
  return { store, item, stop, admin, reader, get, post, events };
}

describe("the Reports view data", () => {
  test("AC-1.3 AC-3.1 AC-3.3 a repository, chosen dates and malformed dates", async () => {
    const w = await world();
    w.item("a1", "alpha", "2026-12-12T00:00:00.000Z");
    w.item("a2", "alpha", "2026-12-27T00:00:00.000Z");
    w.item("b1", "beta", "2026-12-20T00:00:00.000Z");
    const view = async (query: string) => (await (await w.get(`/api/v1/views/reports?${query}`)).json()) as { report: { range: unknown; delivery: { stopFree: { of: number } } } };
    const dated = await view("from=2026-12-12&to=2026-12-26");
    expect(dated.report.range).toEqual({ from: "2026-12-12", to: "2026-12-26" });
    expect(dated.report.delivery.stopFree.of).toBe(2);
    expect((await view("from=2026-12-12&to=2026-12-26&repository=alpha")).report.delivery.stopFree.of).toBe(1);
    expect((await w.get("/api/v1/views/reports?repository=nope")).status).toBe(404);
    for (const query of ["from=2026-13-45&to=2026-12-26", "from=yesterday&to=2026-12-26", "from=2026-12-12", "from=2026-12-12&to=2026-12-01"]) {
      const response = await w.get(`/api/v1/views/reports?${query}`);
      expect({ query, status: response.status }).toEqual({ query, status: 400 });
      expect(JSON.stringify(await response.json())).toMatch(/from|to/);
    }
  });

  test("AC-67.1 AC-67.2 AC-68.1 AC-69.1 each figure opens the items or stops behind it, in scope; unknown figures and dates are refused", async () => {
    const w = await world();
    for (const [id, merged] of [["a1", "2026-12-15T00:00:00.000Z"], ["a2", "2026-12-16T00:00:00.000Z"], ["a3", "2026-12-17T00:00:00.000Z"], ["a4", "2026-12-18T00:00:00.000Z"]] as const) w.item(id, "alpha", merged);
    w.item("b1", "beta", "2026-12-15T00:00:00.000Z");
    w.item("prev", "alpha", "2026-12-05T00:00:00.000Z");
    w.stop("a1", "Environment", "2026-12-14T00:00:00.000Z");
    w.stop("a1", "Environment", "2026-12-14T06:00:00.000Z");
    w.stop("a2", "Environment", "2026-12-15T00:00:00.000Z");
    const query = "from=2026-12-12&to=2026-12-26&repository=alpha";
    const drill = async (extra: string) => (await (await w.get(`/api/v1/reports/drilldown?${query}&${extra}`)).json()) as { drilldown: { entries: Array<{ title: string; open?: boolean; period?: string }> } };
    expect((await drill("figure=cohort")).drilldown.entries).toHaveLength(4);
    expect((await drill("figure=stop-free")).drilldown.entries).toHaveLength(2);
    expect((await drill("figure=without-person")).drilldown.entries).toHaveLength(4);
    expect((await drill("figure=cause-items&value=Environment")).drilldown.entries).toHaveLength(2);
    const stops = (await drill("figure=cause-stops&value=Environment")).drilldown.entries;
    expect(stops.map((entry) => entry.title).sort()).toEqual(["Item 1", "Item 1", "Item 2"]);
    // The first stop of Item 1 was followed by a second one, so no record says who cleared it; the other two are still open.
    expect(stops.filter((entry) => entry.open === true)).toHaveLength(2);
    expect((await drill("figure=comparison")).drilldown.entries.map((entry) => entry.period).sort()).toEqual(["preceding", "selected", "selected", "selected", "selected"]);
    for (const bad of ["figure=nonsense", "figure=cause-stops", "figure=actor-stops&value=Nobody"]) expect((await w.get(`/api/v1/reports/drilldown?${query}&${bad}`)).status).toBe(404);
    expect((await w.get("/api/v1/reports/drilldown?from=2026-13-45&to=2026-12-26&figure=cohort")).status).toBe(400);
    expect((await w.get("/api/v1/reports/drilldown?repository=nope&figure=cohort")).status).toBe(404);
    expect((await w.get(`/api/v1/reports/drilldown?figure=cohort`, null)).status).toBe(401);
    // The view data carries the drill-down the address names.
    const view = (await (await w.get(`/api/v1/views/reports?${query}&figure=stop-free`)).json()) as { report: { drilldown: { entries: unknown[] } } };
    expect(view.report.drilldown.entries).toHaveLength(2);
  });
});

describe("correcting a stop's cause from the dashboard", () => {
  test("AC-44.1 AC-44.2 a superuser moves the stop to the corrected cause in later reports, and a repeat changes nothing", async () => {
    const w = await world();
    w.item("a1", "alpha", "2026-12-20T00:00:00.000Z");
    w.item("a2", "alpha", "2026-12-20T00:00:00.000Z");
    w.item("a3", "alpha", "2026-12-20T00:00:00.000Z");
    const first = w.stop("a1", "CI failure", "2026-12-15T00:00:00.000Z");
    w.stop("a2", "Environment", "2026-12-15T00:00:00.000Z");
    const legacy = w.stop("a3", null, "2026-12-15T00:00:00.000Z");
    const causes = async () => ((await (await w.get("/api/v1/views/reports?period=30d")).json()) as { report: { delivery: { causes: Array<{ cause: string; stops: number }> } } }).report.delivery.causes.map((row) => [row.cause, row.stops]);
    expect(await causes()).toEqual([["Environment", 1], ["CI failure", 1], ["Not recorded", 1]]);

    const after = w.events.latestSeq();
    const response = await w.post(`/api/issues/${encodeURIComponent("a1")}/stops/${encodeURIComponent(first)}/cause`, { cause: "Needs a decision" }, w.admin);
    expect(response.status).toBe(202);
    expect(w.events.read({ afterSeq: after }).map((event) => [event.type, event.payload])).toEqual([["command.accepted", { command: "stop.correctCause" }]]);
    expect(await causes()).toEqual([["Environment", 1], ["Needs a decision", 1], ["Not recorded", 1]]);

    expect((await w.post(`/api/issues/a3/stops/${legacy}/cause`, { cause: "Flaky test" }, w.admin)).status).toBe(202);
    const events = w.store.events().latestSeq();
    expect((await w.post(`/api/issues/a3/stops/${legacy}/cause`, { cause: "Flaky test" }, w.admin)).status).toBe(202);
    expect(w.store.events().read({ afterSeq: events }).map((event) => event.type)).not.toContain("stop.causeCorrected");
    expect(await causes()).toEqual([["Environment", 1], ["Flaky test", 1], ["Needs a decision", 1]]);
  });

  test("AC-10.1 a superuser's correction to Deploy records Deploy as the stop's cause", async () => {
    const w = await world();
    w.item("a1", "alpha", "2026-12-20T00:00:00.000Z");
    const stop = w.stop("a1", "Other", "2026-12-15T00:00:00.000Z");
    const after = w.store.events().latestSeq();
    expect((await w.post(`/api/issues/a1/stops/${encodeURIComponent(stop)}/cause`, { cause: "Deploy" }, w.admin)).status).toBe(202);
    expect(w.store.stopCause(stop)).toBe("Deploy");
    expect(w.store.events().read({ afterSeq: after }).filter((event) => event.type === "stop.causeCorrected").map((event) => event.payload)).toEqual([{ stopId: stop, cause: "Deploy" }]);
  });

  test("AC-46.1 a signed-in account that is not a superuser, and a request with no session or no CSRF token, cannot correct a cause", async () => {
    const w = await world();
    w.item("a1", "alpha", "2026-12-20T00:00:00.000Z");
    const stopId = w.stop("a1", "CI failure", "2026-12-15T00:00:00.000Z");
    const url = `/api/issues/a1/stops/${stopId}/cause`;
    expect((await w.post(url, { cause: "Other" }, w.reader)).status).toBe(403);
    expect((await w.post(url, { cause: "Other" }, null)).status).toBe(401);
    expect((await w.post(url, { cause: "Other" }, w.admin, false)).status).toBe(403);
    expect(w.store.stopCause(stopId)).toBe("CI failure");
  });

  test("AC-48.1 a value outside the list is refused and the cause stays", async () => {
    const w = await world();
    w.item("a1", "alpha", "2026-12-20T00:00:00.000Z");
    const stopId = w.stop("a1", "Environment", "2026-12-15T00:00:00.000Z");
    for (const bad of ["Bogus", "", "not recorded", "Not recorded", "ci failure"]) {
      const response = await w.post(`/api/issues/a1/stops/${stopId}/cause`, { cause: bad }, w.admin);
      expect({ bad, status: response.status }).toEqual({ bad, status: 400 });
    }
    expect(w.store.stopCause(stopId)).toBe("Environment");
    expect((await w.post(`/api/issues/a1/stops/missing/cause`, { cause: "Other" }, w.admin)).status).toBe(404);
  });
});
