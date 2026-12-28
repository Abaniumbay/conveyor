import { afterEach, describe, expect, jest, test } from "bun:test";

import type { CommandActor } from "../../../src/commands/bus";
import { changesDashboard } from "../../../src/plugins/dashboard/feed";
import type { DashboardPatch } from "../../../src/web/model";
import { dashboardOf } from "../../support/dashboard";
import { cleanFixtures, fixture, id } from "../../support/machines-fixture";
import { advance } from "../../support/wait";

cleanFixtures();
// The feed's settle timer runs on the test's fake clock.
afterEach(() => { jest.useRealTimers(); });

const operator: CommandActor = { kind: "user", id: "root", name: "root", role: "superuser" };

describe("the live dashboard and promotion", () => {
  test("AC-39.2 a promotion and the end of one are changes the feed patches onto the card, without a reload", async () => {
    jest.useFakeTimers();
    const t = await fixture({ workers: false });
    t.issue(31);
    const { feed } = dashboardOf(t.service);
    expect(changesDashboard("item.promoted")).toBe(true);
    expect(changesDashboard("item.unpromoted")).toBe(true);
    // Let the events of the setup settle, so only the commands below invalidate the feed.
    await t.store.events().settled();
    await advance(600);
    expect(feed.snapshot().model.items[id(31)]).toMatchObject({ promoted: false, promotable: true });
    await t.store.events().settled();
    await advance(600);
    const messages: Array<{ kind: string; patch?: DashboardPatch }> = [];
    const subscription = feed.subscribe((message) => messages.push(message as never), null);
    const cardPatches = () => messages.flatMap((message) => (message.kind === "patch" && message.patch?.entity === "item" && message.patch.id === id(31) ? [message.patch.data] : []));
    await t.service.commands.dispatch("item.promote", { issueId: id(31) }, operator);
    await t.store.events().settled();
    await advance(1_500);
    expect(cardPatches()).toEqual([expect.objectContaining({ promoted: true })]);
    await t.service.commands.dispatch("item.unpromote", { issueId: id(31) }, operator);
    await t.store.events().settled();
    await advance(1_500);
    subscription.unsubscribe();
    expect(cardPatches()).toEqual([expect.objectContaining({ promoted: true }), expect.objectContaining({ promoted: false })]);
    expect(feed.snapshot().model.items[id(31)]).toMatchObject({ promoted: false });
    t.store.close();
  });
});
