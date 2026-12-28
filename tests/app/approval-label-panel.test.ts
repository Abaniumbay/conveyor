import { afterEach, describe, expect, test } from "bun:test";

import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";
import { dashboardViews, webDependenciesOf } from "../support/dashboard";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";
import { renderDashboard } from "../support/render-dashboard";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const label = (stage: string) => `conveyor:${stage}:approval-required`;

/** A world whose real service reads the source after its own writes, with the item at implementation and these labels. */
async function atImplementation(labels: string[], options: Parameters<typeof deliveryWorld>[0] = {}): Promise<DeliveryWorld> {
  world = await deliveryWorld({ publicLifecycle: true, ...options });
  const w = world;
  w.editLabelsOnGitHub(() => ["conveyor", "conveyor:implementation", ...labels]);
  await w.service.syncRepository("conveyor");
  await w.store.events().settled();
  return w;
}

const view = (w: DeliveryWorld) => dashboardViews(w.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" });
const boardGate = (w: DeliveryWorld, stage: string) => view(w).selectedIssue?.manualGates?.find((gate) => gate.kind === "board" && gate.stageId === stage);
const superuser = { id: "admin-id", username: "admin", role: "superuser" as const, avatar: "🐼" };
/** The rendered switch of a stage: its aria-checked, or null when there is none. */
const switchOf = (w: DeliveryWorld, stage: string): string | null => {
  const html = renderDashboard({ ...view(w), account: superuser });
  const form = html.split("<form").find((part) => part.includes('action="/manual-gates/requirement"') && part.includes(`name="stageId" value="${stage}"`));
  return /role="switch" aria-checked="(true|false)"/.exec(form ?? "")?.[1] ?? null;
};

/** The real web route with a signed-in superuser: posts the panel switch of `stage`. */
function panel(w: DeliveryWorld) {
  const account = { ...superuser, sessionVersion: 1, passwordHash: hashPassword("admin password", { salt: "0123456789abcdef" }) };
  const auth = createWebAuth({
    passwordHash: undefined, sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
    accountById: (id) => id === account.id ? account : null, accountByUsername: (name) => name === account.username ? account : null,
  });
  const session = auth.createSession(account)!;
  const handler = createWebHandler(webDependenciesOf(w.service, auth, "admin"));
  return async (stage: string, required: boolean) => {
    const response = await handler(new Request("http://localhost/manual-gates/requirement", {
      method: "POST",
      headers: { cookie: session.cookie.split(";", 1)[0]!, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: session.csrfToken, issueId: "issue", stageId: stage, required: String(required) }),
    }));
    await w.store.events().settled();
    return response;
  };
}

describe("the panel's board-approval switch writes the label", () => {
  test("AC-10.1 turning it on adds the stage's approval label and keeps the others", async () => {
    const w = await atImplementation([]);
    const response = await panel(w)("review", true);

    expect(response.status).toBe(303);
    expect(w.sourceLabels()).toEqual(expect.arrayContaining(["conveyor", "conveyor:implementation", label("review")]));
    expect(boardGate(w, "review")).toMatchObject({ required: true });
  });

  test("AC-11.1 turning it off removes only that stage's label", async () => {
    const w = await atImplementation([label("review"), label("merge")]);
    expect(boardGate(w, "review")).toMatchObject({ required: true });
    await panel(w)("review", false);

    expect(w.sourceLabels()).not.toContain(label("review"));
    expect(w.sourceLabels()).toEqual(expect.arrayContaining(["conveyor", "conveyor:implementation", label("merge")]));
    expect(boardGate(w, "review")).toMatchObject({ required: false });
  });

  test("AC-38.1 with an alias the switch adds the alias, not the default label", async () => {
    const w = await atImplementation([], { approvalAliases: { review: "conveyor:signoff-review" } });
    await panel(w)("review", true);

    expect(w.sourceLabels()).toContain("conveyor:signoff-review");
    expect(w.sourceLabels()).not.toContain(label("review"));
  });

  test("AC-38.2 switching it off removes the alias label", async () => {
    const w = await atImplementation(["conveyor:signoff-review"], { approvalAliases: { review: "conveyor:signoff-review" } });
    await panel(w)("review", false);

    expect(w.sourceLabels()).not.toContain("conveyor:signoff-review");
  });
});

describe("the panel shows the labels on the source", () => {
  test("AC-12.1 a label added on the source turns the switch on", async () => {
    const w = await atImplementation([]);
    expect(boardGate(w, "review")).toMatchObject({ required: false });
    expect(switchOf(w, "review")).toBe("false");

    w.editLabelsOnGitHub((labels) => [...labels, label("review")]);
    await w.service.syncRepository("conveyor");

    expect(boardGate(w, "review")).toMatchObject({ stageId: "review", kind: "board", required: true });
    expect(switchOf(w, "review")).toBe("true");
  });

  test("AC-13.1 a label removed on the source turns the switch off", async () => {
    const w = await atImplementation([label("review")]);
    expect(switchOf(w, "review")).toBe("true");

    w.editLabelsOnGitHub((labels) => labels.filter((entry) => entry !== label("review")));
    await w.service.syncRepository("conveyor");

    expect(boardGate(w, "review")).toMatchObject({ required: false });
    expect(switchOf(w, "review")).toBe("false");
  });

  test("AC-20.1 a label that names no stage is shown as a warning, as text", async () => {
    const unknown = "conveyor:<b>nonesuch</b>:approval-required";
    const w = await atImplementation([unknown]);
    expect(view(w).selectedIssue?.approvalWarnings).toEqual([expect.stringContaining(unknown)]);

    const html = renderDashboard({ ...view(w), account: superuser });
    const warnings = /<ul class="issue-label-warnings"[\s\S]*?<\/ul>/.exec(html)?.[0] ?? "";
    expect(warnings).toContain("conveyor:&lt;b>nonesuch&lt;/b>:approval-required");
    expect(warnings).not.toContain("<b>");
  });
});
