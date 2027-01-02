import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildReport } from "../../src/app/reports";
import type { ConveyorConfig } from "../../src/config/load";
import { STOP_CAUSES } from "../../src/core/stop-cause";
import { withEventContext } from "../../src/events/context";
import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const ISSUE = "github:owner/my-app#1";
const detail = { reason: "r", requiredFixes: [], resultStatus: null };

async function open(directory?: string) {
  const root = directory ?? await mkdtemp(path.join(tmpdir(), "conveyor-stop-causes-"));
  if (directory === undefined) directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  return { store, root };
}

async function world() {
  const { store, root } = await open();
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  store.upsertIssue({ id: ISSUE, repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "T", body: "B", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z" });
  let sequence = 0;
  const stop = (cause?: string) => {
    const id = `stop-${++sequence}`;
    store.beginStageTransition({ id, issueId: ISSUE, fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null, detail, ...(cause === undefined ? {} : { cause: cause as never }) });
    store.completeStageTransition(id);
    return id;
  };
  return { store, root, stop };
}

describe("stop causes", () => {
  test("AC-54.1 AC-55.1 AC-56.1 a stop's clearance is recorded when the action takes effect, bound to the stop it was issued against", async () => {
    const { store, stop } = await world();
    const first = stop("Environment");
    // A pause leaves the stop open and keeps its id.
    store.recordJourneyEvent({ issueId: ISSUE, stage: "implementation", kind: "paused", reason: "paused" });
    expect(store.openStopId(ISSUE)).toBe(first);
    withEventContext({ actor: { kind: "user", id: "ada" } }, () => store.recordRequeue({ issueId: ISSUE, reason: "resume", stopId: store.openStopId(ISSUE) }));
    // The last action on an open stop is the one that ended it.
    const captured = store.openStopId(ISSUE);
    withEventContext({ actor: { kind: "agent", id: "run-1" } }, () => store.recordRequeue({ issueId: ISSUE, reason: "retry", stopId: captured }));
    store.recordJourneyEvent({ issueId: ISSUE, stage: "implementation", kind: "resumed", reason: "resumed" });
    expect(store.openStopId(ISSUE)).toBeNull();
    // An action on an item in no stop, or by an actor that is not recorded, takes credit for nothing.
    withEventContext({ actor: { kind: "user", id: "ada" } }, () => store.recordRequeue({ issueId: ISSUE, reason: "message", stopId: store.openStopId(ISSUE) }));
    const second = stop("Other");
    withEventContext({ actor: { kind: "system", id: null } }, () => store.recordRequeue({ issueId: ISSUE, reason: "retry", stopId: second }));
    const third = stop("Other");
    store.recordWorkflowLabelsEdited({ issueId: ISSUE, repositoryId: "repo", number: 1 });
    expect(store.reports().clearances()).toEqual([
      { stop_id: first, actor: "Operator" }, { stop_id: second, actor: "Conveyor" }, { stop_id: third, actor: "Person" },
    ]);
  });

  test("AC-33.1 every stop reads back exactly one cause from the fixed list after a restart", async () => {
    const { store, root, stop } = await world();
    const ids = [...STOP_CAUSES.map((cause) => stop(cause)), stop()];
    store.close();
    const reopened = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const read = ids.map((id) => reopened.stopCause(id));
    expect(read.slice(0, STOP_CAUSES.length)).toEqual([...STOP_CAUSES]);
    // A stop recorded without a cause is Other: nothing is null, nothing is a list.
    expect(read.at(-1)).toBe("Other");
    for (const cause of read) expect(STOP_CAUSES as readonly (string | null)[]).toContain(cause);
    reopened.close();
  });

  test("AC-33.2 a value outside the list is refused and no row holds it, in code and in the schema", async () => {
    const { store, stop } = await world();
    expect(() => stop("Bogus")).toThrow("not a stop cause");
    expect(() => stop("Not recorded")).toThrow("not a stop cause");
    expect(store.sqlite().query("SELECT COUNT(*) AS n FROM stage_transitions").get()).toEqual({ n: 0 });
    // Even a raw write cannot put an unknown cause in: the column checks it.
    expect(() => store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, status, created_at, kind, cause) VALUES ('x', ?, 'completed', 'now', 'stopped', 'Bogus')").run(ISSUE)).toThrow();
  });

  test("AC-33.3 the stop's cause is recorded with its journey event, and a repeat records none", async () => {
    const { store, stop } = await world();
    const before = store.events().latestSeq();
    const id = stop("Deploy");
    const recorded = store.events().read({ afterSeq: before });
    expect(recorded.map((event) => event.type)).toEqual(["journey.recorded"]);
    expect(recorded[0]?.payload).toMatchObject({ transitionId: id, kind: "stopped", cause: "Deploy" });
    const again = store.events().latestSeq();
    store.completeStageTransition(id);
    expect(store.events().read({ afterSeq: again })).toEqual([]);
  });

  test("AC-44 AC-48 a correction records one event and a repeat none; a value outside the list is refused", async () => {
    const { store, stop } = await world();
    const id = stop("CI failure");
    const before = store.events().latestSeq();
    expect(store.correctStopCause({ issueId: ISSUE, stopId: id, cause: "Needs a decision" })).toBe(true);
    expect(store.stopCause(id)).toBe("Needs a decision");
    const corrected = store.events().read({ afterSeq: before });
    expect(corrected.map((event) => event.type)).toEqual(["stop.causeCorrected"]);
    expect(corrected[0]?.payload).toEqual({ stopId: id, cause: "Needs a decision" });
    const after = store.events().latestSeq();
    expect(store.correctStopCause({ issueId: ISSUE, stopId: id, cause: "Needs a decision" })).toBe(false);
    expect(store.events().read({ afterSeq: after })).toEqual([]);
    for (const bad of ["Bogus", "", "not recorded", "Not recorded", "ci failure"]) {
      expect(() => store.correctStopCause({ issueId: ISSUE, stopId: id, cause: bad })).toThrow();
    }
    expect(store.stopCause(id)).toBe("Needs a decision");
    expect(() => store.correctStopCause({ issueId: "other", stopId: id, cause: "Other" })).toThrow("No such stop");
  });

  test("AC-15.1 AC-49.1 a stop recorded before causes existed has none and can be corrected", async () => {
    const { store, root } = await world();
    store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, status, created_at, completed_at, kind) VALUES ('legacy', ?, 'completed', 'now', 'now', 'stopped')").run(ISSUE);
    expect(store.stopCause("legacy")).toBeNull();
    store.close();
    const reopened = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    expect(reopened.stopCause("legacy")).toBeNull();
    expect(reopened.correctStopCause({ issueId: ISSUE, stopId: "legacy", cause: "Flaky test" })).toBe(true);
    expect(reopened.stopCause("legacy")).toBe("Flaky test");
    reopened.close();
  });

  test("a return records the gate that sent the item back", async () => {
    const { store } = await world();
    store.beginStageTransition({ id: "back", issueId: ISSUE, fromStage: "review", toStage: "implementation", kind: "correction", sourceMutationId: null, detail, gate: "ci.passed" });
    store.completeStageTransition("back");
    const row = store.sqlite().query("SELECT gate, cause FROM stage_transitions WHERE id = 'back'").get();
    expect(row).toEqual({ gate: "ci.passed", cause: null });
  });

  test("AC-12.1 a Deploy stop stored before the last migration still has the cause Deploy after all migrations, and a stop can still be corrected to Deploy", async () => {
    const { store, root, stop } = await world();
    const stored = stop("Deploy");
    const other = stop("Other");
    // The database as schema 78 left it: the last migration's table is not there yet.
    store.sqlite().exec("DROP TABLE stage_entry_heads; DELETE FROM schema_migrations WHERE version >= 79;");
    store.close();
    const migrated = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    expect(migrated.schemaVersion()).toBe(88);
    expect(STOP_CAUSES).toContain("Deploy");
    expect(migrated.stopCause(stored)).toBe("Deploy");
    expect(migrated.correctStopCause({ issueId: ISSUE, stopId: other, cause: "Deploy" })).toBe(true);
    expect(migrated.stopCause(other)).toBe("Deploy");
    migrated.close();
  });

  test("AC-15.1 AC-49.1 a database migrated from schema 71 keeps its stops, which reports label Not recorded and count against the item", async () => {
    const { store, root } = await world();
    store.sqlite().query("INSERT INTO enrollments(id, issue_id, generation, status, started_at) VALUES ('e1', ?, 1, 'active', '2026-12-01T00:00:00.000Z')").run(ISSUE);
    store.sqlite().query("INSERT INTO pull_requests(id, enrollment_id, source_number, url, state, merged_at, updated_at) VALUES ('pr', 'e1', 5, 'u', 'merged', '2026-12-20T00:00:00.000Z', 'now')").run();
    store.sqlite().query("INSERT INTO stage_transitions(id, issue_id, from_stage, to_stage, status, created_at, completed_at, kind) VALUES ('old-stop', ?, 'implementation', 'implementation', 'completed', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', 'stopped')").run(ISSUE);
    // The database as schema 73 left it: no cause, gate, code reference or check executions.
    store.sqlite().exec("DROP INDEX stage_transitions_kind_idx; ALTER TABLE stage_transitions DROP COLUMN cause; ALTER TABLE stage_transitions DROP COLUMN gate; ALTER TABLE step_executions DROP COLUMN code_ref; DROP TABLE check_executions; DROP TABLE stop_clearances; DELETE FROM schema_migrations WHERE version >= 78;");
    store.close();
    const migrated = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    expect(migrated.schemaVersion()).toBe(88);
    const config = { settings: { stopFreeTarget: 90 }, repositories: { repo: { pipeline: "p" } }, pipelines: { p: { stages: [] } } } as unknown as ConveyorConfig;
    const { delivery } = buildReport({ store: migrated, config, period: "30d", repository: null, now: new Date("2026-12-26T00:00:00.000Z") });
    expect(delivery.stopFree).toEqual({ count: 0, of: 1, share: 0 });
    expect(delivery.causes).toMatchObject([{ cause: "Not recorded", stops: 1, items: 1 }]);
    migrated.close();
  });
});
