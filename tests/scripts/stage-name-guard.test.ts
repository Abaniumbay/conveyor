import { describe, expect, test } from "bun:test";
import path from "node:path";

import { describeViolation, findStageNameViolations, packagedStageNames, stageNameViolations } from "../../scripts/stage-name-guard";

const ROOT = path.join(import.meta.dir, "../..");
const names = await packagedStageNames(ROOT);
const violations = (file: string, source: string) => stageNameViolations(file, source, names);

describe("the stage name guard", () => {
  test("AC-33.1: the packaged stage names are the ones it knows", () => {
    expect(names).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "quality", "review", "merge", "deploy", "verify", "cleanup"]);
  });

  describe.each(names)("a hard-coded stage name %s", (name) => {
    const forms: Array<[string, string]> = [
      ["a comparison of a stage id", `if (stageId === "${name}") run();`],
      ["a negated comparison of a stage's id", `if (stage.id !== "${name}") run();`],
      ["a comparison with the name first", `if ("${name}" === stage) run();`],
      ["a case of a switch on a stage", `switch (stage) {\n  case "${name}":\n    run();\n}`],
      ["a list tested against a stage id", `if (["${name}", "x"].includes(stageId)) run();`],
      ["a constant compared with a stage id", `const WANTED = "${name}";\nif (WANTED === stage.id) run();`],
      ["a constant under a stage-like name", `export const ${name.toUpperCase().replace(/\W/g, "_")}_STAGE = "${name}";`],
      ["a default for a stage option", `function f(options: { reviewStage?: string }) { const { reviewStage = "${name}" } = options; }`],
    ];
    test.each(forms)("AC-33.1: %s is one violation naming the file and the stage", (_form, source) => {
      const found = violations("src/tasks/example.ts", source);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ file: "src/tasks/example.ts", name });
      expect(describeViolation(found[0]!)).toContain(`src/tasks/example.ts`);
      expect(describeViolation(found[0]!)).toContain(`"${name}"`);
    });
  });

  test.each([
    [`if (stageId === "ship") run();`, "ship"],
    [`if ("smoke" !== stage.id) run();`, "smoke"],
    [`if (row.stage_id === 'tidy') run();`, "tidy"],
  ])("AC-33.1: a comparison of a stage id with a name the packaged list does not have is a violation: %s", (source, name) => {
    expect(violations("src/tasks/example.ts", source)).toEqual([expect.objectContaining({ name })]);
  });

  test("AC-33.3: a stage id compared with a type or a value read from configuration is not a violation", () => {
    expect(violations("src/tasks/example.ts", `if (typeof stage.id === "string") run();\nif (stageId === input.returnStage) run();\nif (other === "ship") run();`)).toEqual([]);
  });

  test("AC-33.2: the code in src names no stage", async () => {
    const found = await findStageNameViolations(ROOT);
    expect(found.map(describeViolation)).toEqual([]);
  });

  test("AC-33.3: other uses of the same words are not flagged", () => {
    const source = [
      `if (kind === "review") return artifact;`,
      `if (changeOperation === "merge") return;`,
      `const request = { method: "merge" };`,
      `if (section === "refinement") return;`,
      `type ManagedSectionName = "refinement" | "breakdown";`,
      `const description = "Moves the item past the deploy stage once it is merged.";`,
      `type StageRole = "review" | "planning";`,
    ].join("\n");
    expect(violations("src/tasks/example.ts", source)).toEqual([]);
  });

  test("AC-34.1: a stage id read from configuration used as a reference is permitted", () => {
    const source = [
      `const found = stages.find((stage) => stage.id === stageId);`,
      `if (route.return === input.returnStage) return;`,
      `const reviewStage = stagesWithTask(stages, "change.findingsResolved")[0]?.id;`,
      `if (stage.id === reviewStage) return;`,
      `const at = stages.indexOf(stageId);`,
      `if (cursor.stage === stageId) return;`,
    ].join("\n");
    expect(violations("src/tasks/example.ts", source)).toEqual([]);
  });

  test("AC-35.1: stored historical data may name an old stage, but only where the guard says so", () => {
    const stored = `const rounds = rows.filter((row) => row.stage_id === "review");`;
    expect(violations("src/db/reports.ts", stored)).toEqual([]);
    expect(violations("src/tasks/example.ts", stored)).toHaveLength(1);
  });

  test("AC-36.1: a database migration may name an old stage, and the real migrations file is not flagged", async () => {
    const source = `db.run("UPDATE runs SET stage_id = 'review' WHERE kind = 'reviewer'");\nif (stageId === "deploy") fix();`;
    expect(violations("src/db/migrations.ts", source)).toEqual([]);
    expect((await findStageNameViolations(ROOT)).filter((violation) => violation.file === "src/db/migrations.ts")).toEqual([]);
  });

  test("AC-37.1: the legacy configuration import may name old stages, other configuration code may not", () => {
    const source = `if (stage.id === "implementation") migrate(stage);`;
    for (const file of ["src/config/migrate.ts", "src/config/migrate-stages.ts", "src/config/legacy/pipelines.ts"]) expect(violations(file, source)).toEqual([]);
    for (const file of ["src/config/load.ts", "src/app/example.ts"]) expect(violations(file, source)).toHaveLength(1);
  });
});
