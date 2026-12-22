import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

test("AC-7.1: docs/workers.md says where the machine of a step is shown, documents the timeline and drops the Journey's list", async () => {
  const text = await readFile(path.join(import.meta.dir, "../../docs/workers.md"), "utf8");
  for (const phrase of ["the board and **Active work**", "**Activity**", "System panel's summary line", "each worker's page", "`conveyor item history`", "`conveyor item logs`", "`conveyor status`", "`conveyor worker show pi`"]) expect(text).toContain(phrase);
  expect(text).toMatch(/running or waiting step/);
  expect(text).toMatch(/connected and was lost, when it was drained and resumed, and when its release changed/);
  expect(text).toContain("from the handshake");
  expect(text).not.toContain("Journey");
  expect(text).not.toContain("Technical logs");
});
