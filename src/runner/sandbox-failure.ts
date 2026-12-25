/**
 * Bubblewrap's own setup errors, as printed when a command inside an agent's sandbox cannot start
 * (`bwrap: No permissions to create a new namespace`, `bwrap: Can't mount …`, `error building bubblewrap command`).
 * An ordinary command failure (a test failure, a missing file, `bwrap: execvp x: No such file`) does not match.
 * The error starts its line: a log line or source text that quotes it is output of a command that did run.
 */
const SANDBOX_SETUP_ERROR =
  /^[ \t]*(?:error: )?(?:bwrap: (?:No permissions[^\n]*|Can't [^\n]*|Creating new namespace failed[^\n]*|setting up uid map[^\n]*|Failed [^\n]*)|error building bubblewrap command[^\n]*)/im;

/** A command that never started prints its setup error and little else; one that ran and printed the same words, such as a test suite, has more to say. */
const MAX_SETUP_OUTPUT_LINES = 10;

/** The first sandbox setup error in a failed command's output, or null. */
export function sandboxSetupError(output: unknown): string | null {
  if (typeof output !== "string") return null;
  if (output.split("\n").filter((line) => line.trim() !== "").length > MAX_SETUP_OUTPUT_LINES) return null;
  return SANDBOX_SETUP_ERROR.exec(output)?.[0].trim() ?? null;
}
