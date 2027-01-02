import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const root = path.join(import.meta.dir, "../..");

describe("dashboard documentation", () => {
  test("ships the Active work screenshot showing the repository chip", async () => {
    const [dashboard, screenshot] = await Promise.all([
      readFile(path.join(root, "docs/dashboard.md"), "utf8"),
      readFile(path.join(root, "docs/screenshots/board-active-work.png")),
    ]);

    expect(dashboard).toContain("screenshots/board-active-work.png");
    expect(dashboard).toContain("repository chip");
    expect(screenshot.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  });

  test("explains what the time on a board card shows", async () => {
    const dashboard = await readFile(path.join(root, "docs/dashboard.md"), "utf8");
    const passage = dashboard.split("\n\n").find((paragraph) => paragraph.includes("working time in its current stage")) ?? "";

    expect(passage).toContain("counts only while the item is active");
    expect(passage).toContain("fixed once it stops");
    expect(passage).toMatch(/Done item shows its whole time/);
  });

  test("documents the item detail stage badge and source link", async () => {
    const [dashboard, specification] = await Promise.all([
      readFile(path.join(root, "docs/dashboard.md"), "utf8"),
      readFile(path.join(root, "SPEC.md"), "utf8"),
    ]);

    expect(dashboard).toContain("stage badge");
    expect(dashboard).toContain("source issue from every tab");
    expect(specification).toContain("Item tab shows the item's stage badge");
    expect(specification).toContain("source-issue link");
  });

  test("documents live-stream recovery, keep-alives, and expired sessions", async () => {
    const [dashboard, specification] = await Promise.all([
      readFile(path.join(root, "docs/dashboard.md"), "utf8"),
      readFile(path.join(root, "SPEC.md"), "utf8"),
    ]);

    expect(dashboard).toContain("Reconnecting…");
    expect(dashboard).toContain("keep-alive event every four seconds");
    expect(dashboard).toContain("goes to the sign-in form and returns to the same address");
    expect(specification).toContain("EventSource-observable keep-alive every four seconds");
    expect(specification).toContain("a stream silent for twelve seconds or closed by the browser is reopened from the last applied patch");
    expect(specification).toContain("A page whose session ended goes to the sign-in form");
  });

  test("documents the gates part of Setup", async () => {
    const dashboard = await readFile(path.join(root, "docs/dashboard.md"), "utf8");
    const start = dashboard.indexOf("## Setup");
    const section = dashboard.slice(start, dashboard.indexOf("\n## ", start + 1));
    for (const phrase of ["Enter gates", "Exit gates", "function gate", "built-in check", "labelled with the repository", "next evaluation", "`scripts/`", "replaces it", "overrides.stages"]) {
      expect(section).toContain(phrase);
    }
  });
});

describe("dashboard documentation of usage", () => {
  test("AC-8.1: describes output tokens, estimates, incomplete totals and rounds", async () => {
    const dashboard = await readFile(path.join(root, "docs/dashboard.md"), "utf8");
    for (const phrase of [
      "output tokens come from the run's final event",
      "ended without one",
      "recorded before this was kept",
      "marks its output tokens as incomplete",
      "estimate at API prices, not what a subscription pays",
      "marked incomplete",
      "price unknown",
      "stage's time is the sum of its rounds",
      "lists each round",
    ]) expect(dashboard).toContain(phrase);
  });
});
