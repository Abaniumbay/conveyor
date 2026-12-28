import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const SECTION = "## 4. Rules that protect correctness";

/** The text of a `## ` section of AGENTS.md, from its heading up to the next one. */
async function section(heading: string): Promise<string> {
  const guide = await readFile(path.join(import.meta.dir, "../../AGENTS.md"), "utf8");
  const start = guide.indexOf(`\n${heading}\n`);
  if (start === -1) throw new Error(`AGENTS.md has no section "${heading}"`);
  const rest = guide.slice(start + 1 + heading.length);
  const next = rest.search(/\n## /);
  return next === -1 ? rest : rest.slice(0, next);
}

/** The numbered rules of a section: each starts with `N. ` at the start of a line and runs to the next one. */
const rules = (text: string) => text.split(/\n(?=\d+\. )/).filter((rule) => /^\d+\. /.test(rule));

test("AC-38.1: the rules that protect correctness say that stage names belong to the user's configuration", async () => {
  const rule = rules(await section(SECTION)).find((entry) => /stage names belong to the user's configuration/i.test(entry));
  expect(rule).toBeDefined();
  expect(rule).toMatch(/never decides anything by a stage name/i);
  expect(rule).toMatch(/tasks and settings/i);
  // The rule is in this section only.
  for (const other of ["## 5. How to make common changes", "## 6. Tests", "## 7. Code style"]) {
    expect(await section(other)).not.toMatch(/stage names belong to the user's configuration/i);
  }
});
