import { z } from "zod";

/** A relative path inside the base copy: no empty, `.` or `..` segments, no backslash, no NUL, not absolute. */
const reportPath = z.string().refine(
  (value) => value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") && value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
  "must be a relative path inside the repository (no leading /, no empty, . or .. segments)",
);

/**
 * `settings.baseTests` of a repository: how `change.baseTestsRun` runs an item's linked criterion tests against the base
 * branch's production code. `command` is a script that reads the request on stdin and writes a JUnit report at `report`.
 */
export const baseTestsSettingsSchema = z
  .object({
    /** The script that runs the listed tests; relative paths resolve from the configuration folder. */
    command: z.string().min(1, "must be a script path"),
    /** The argv prefix the script path is appended to; default `bun run`. `[]` executes the script itself. */
    interpreter: z.array(z.string().min(1)).optional(),
    /** Where the command writes its JUnit report, relative to the base copy. */
    report: reportPath,
    /** Globs of the repository's test files: those the change added or modified keep their change-head content in the copy. */
    testFiles: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type BaseTestsSettings = z.output<typeof baseTestsSettingsSchema>;
