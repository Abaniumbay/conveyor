import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

describe("stop-explanation instructions and documentation", () => {
  test("operator instructions state the five parts and the option rules", async () => {
    for (const file of ["examples/config/instructions/omid.md", "skills/conveyor-operator/SKILL.md"]) {
      const text = await readFile(file, "utf8");
      for (const needle of ["operator.recordStopExplanation", "whatHappened", "certain, likely or unknown", "Say unknown", "finishedWork", "whoActs", "two to four", "exactly one recommended", "recommendedReason", "Conveyor writes what each option does", "Do not include log excerpts"]) {
        expect(text).toContain(needle);
      }
      expect(text).not.toContain("recordStopSummary");
    }
  });

  test("SPEC.md and the Operator documentation describe the stop explanation run and the choices", async () => {
    const spec = await readFile("SPEC.md", "utf8");
    expect(spec).toContain("**Stop-explanation run.**");
    expect(spec).toContain("**Choosing an option.**");
    expect(spec).toContain("View full result");
    expect(spec).toContain("fallback");
    const docs = await readFile("docs/operator-mcp.md", "utf8");
    expect(docs).toContain("## Stop explanation");
    expect(docs).toContain("### Choosing an option");
    const dashboard = await readFile("docs/dashboard.md", "utf8");
    for (const needle of ["View full result", "explanation", "fallback"]) expect(dashboard).toContain(needle);
    expect(`${spec}${docs}${dashboard}`).toContain("Operator");
  });
});
