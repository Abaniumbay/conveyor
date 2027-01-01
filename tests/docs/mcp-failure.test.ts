import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

test("operations guide names the mcp.failure event of an unavailable MCP server and the doctor check that finds it ahead of time", async () => {
  const operations = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");

  expect(operations).toContain("mcp.failure");
  expect(operations).toContain("`conveyor doctor` makes the same check ahead of time, in a container of the run's image");
});
