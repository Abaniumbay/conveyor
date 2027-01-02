import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

test("the documents explain how questions and stops are grouped, shown, answered and retried", async () => {
  const mcp = await readFile("docs/operator-mcp.md", "utf8");
  const tasks = await readFile("docs/tasks.md", "utf8");
  const dashboard = await readFile("docs/dashboard.md", "utf8");
  for (const text of ["operator.getOpenCauses", "operator.groupByCause", "owner-started steering run and a scheduled check", "no setting is needed", "no open question or stop", "paused repository", "Recovery, gate-approval and stop-explanation runs"]) {
    expect(mcp, text).toContain(text);
  }
  for (const tool of ["operator.getOpenCauses", "operator.groupByCause"]) expect(tasks, tool).toContain(tool);
  for (const text of ["one card with its cause", "answer of every question in the group", "stays open and the result names it", "retried exactly once", "its result", "not notified again"]) {
    expect(dashboard, text).toContain(text.replace("its result", "its result"));
  }
});
