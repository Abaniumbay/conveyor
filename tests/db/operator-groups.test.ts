import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-operator-groups-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: "h" });
  const account = store.createDashboardUser("reader", "hash");
  store.putPushSubscription(account.id, "https://push.example/one", { p256dh: "key", auth: "secret" });
  store.setPushPreferences(account.id, { questions: true, stopped: true, done: false });
  let number = 0;
  const item = (name: string) => {
    const id = `github:owner/my-app#${++number}`;
    store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: name, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-17T00:00:00Z" });
    store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
    return id;
  };
  /** A question the item asked: its notification is pending. */
  const ask = (name: string) => {
    const id = item(name);
    store.openQuestion({ issueId: id, runId: null, prompt: "Which track?", reason: "r", options: ["stable", "beta"] });
    return id;
  };
  /** A stop of the item, with its notification pending (or withheld). */
  const stop = (name: string, withheld = false) => {
    const id = item(name);
    store.withholdStoppedNotifications = withheld;
    store.beginStageTransition({ id: `stop-${name}`, issueId: id, fromStage: "implementation", toStage: "implementation", kind: "stopped", sourceMutationId: null, detail: { reason: "README unreadable", requiredFixes: [], resultStatus: "blocked", sourceSnapshot: { title: name, body: "" } } });
    store.completeStageTransition(`stop-${name}`);
    store.setIssueProjection(id, { stage: "implementation", state: "blocked", warning: "stopped" });
    store.withholdStoppedNotifications = false;
    return id;
  };
  const join = (issueIds: string[], groupId?: string) => store.operatorGroups().join({ issueIds, cause: "README unreadable", at: "2026-10-17T00:00:00Z", id: () => "g1", ...(groupId ? { groupId } : {}) });
  return { store, item, ask, stop, join, account };
}

test("a member that joins a group keeps no notification of its own", async () => {
  const { store, ask, stop, join } = await world();
  const first = ask("first");
  const second = ask("second");
  const third = stop("third", true);
  expect(store.pendingPushEvents()).toHaveLength(2);
  join([first]);
  join([second, third], "g1");
  const pending = store.pendingPushEvents();
  expect(pending).toHaveLength(1);
  expect(pending[0]!.target).toBe(first);
  // The joiner's withheld stop notification is gone: a hand-over has nothing to release.
  store.releaseWithheldStoppedNotifications(third, "stop-third");
  expect(store.pendingPushEvents().map((event) => event.target)).toEqual([first]);
  expect(store.operatorGroups().get("g1")!.members.map((member) => [member.kind, member.issueId])).toEqual([["question", first], ["question", second], ["stop", third]]);
});

test("joining a group never hides a stop nobody was told about", async () => {
  const { store, ask, stop, join } = await world();
  // The first member's notification was never sent (it is withheld), so the joiner's is the group's first.
  const first = stop("first", true);
  const second = stop("second");
  join([first]);
  join([second], "g1");
  expect(store.pendingPushEvents().map((event) => event.target)).toEqual([second]);
  // A member announced before it joined keeps its delivery record; the next joiner has none of its own to keep.
  const [event] = store.pendingPushEvents();
  const subscription = store.pushEventSubscriptions(event!.id)[0]!;
  expect(store.claimPushDelivery(event!.id, subscription.id)).toBe(true);
  const third = ask("third");
  join([third], "g1");
  expect(store.pendingPushEvents()).toEqual([]);
  const delivered = store.sqlite().query("SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?").get(event!.id) as { n: number };
  expect(delivered.n).toBe(1);
});

test("a delivered notification of a joining member is never deleted", async () => {
  const { store, ask, join } = await world();
  const first = ask("first");
  const second = ask("second");
  const [firstEvent, secondEvent] = store.pendingPushEvents();
  const subscription = store.pushEventSubscriptions(secondEvent!.id)[0]!;
  store.claimPushDelivery(secondEvent!.id, subscription.id);
  join([first]);
  join([second], "g1");
  expect(store.pendingPushEvents().map((event) => event.id)).toEqual([firstEvent!.id]);
  const rows = store.sqlite().query("SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ?").get(secondEvent!.id) as { n: number };
  expect(rows.n).toBe(1);
});

test("a member whose question or stop is no longer open leaves its group", async () => {
  const { store, ask, stop, join } = await world();
  const question = ask("q");
  const stopped = stop("s");
  join([question, stopped]);
  store.answerQuestion(store.getOpenQuestionForIssue(question)!.id, "web", { answer: "beta" });
  expect(store.operatorGroups().get("g1")!.members.map((member) => member.issueId)).toEqual([question, stopped]);
  expect(store.operatorGroups().list()[0]!.members.map((member) => member.issueId)).toEqual([stopped]);
  store.setIssueProjection(stopped, { stage: "implementation", state: "active", warning: null });
  expect(store.operatorGroups().list()).toEqual([]);
});
