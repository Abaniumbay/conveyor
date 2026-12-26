// The complete output of a script step, kept for the recovery of a stop: the result only carries a tail.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { log } from "../log/logger";

/** Where the complete log of one step execution is kept, under the artifacts directory. */
export function scriptLogPath(artifacts: string, itemId: string, executionId: string): string {
  const safe = (part: string) => part.replace(/[^A-Za-z0-9._-]/g, "_");
  return path.join(artifacts, "script-logs", safe(itemId), `${safe(executionId)}.log`);
}

/** Keeps a step's complete output; failing to keep it never changes the step. */
export async function keepScriptLog(artifacts: string | undefined, itemId: string, executionId: string | null, output: string): Promise<void> {
  if (!artifacts || !executionId) return;
  try {
    const file = scriptLogPath(artifacts, itemId, executionId);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, output, { mode: 0o600 });
  } catch (error) {
    log.warn("The complete log of a script step could not be kept", { item: itemId }, error);
  }
}

export async function readScriptLog(artifacts: string, itemId: string, executionId: string): Promise<string | null> {
  try { return await readFile(scriptLogPath(artifacts, itemId, executionId), "utf8"); } catch { return null; }
}

/** Keeps what a step printed: its output when it ended, or the output a failed process carries. */
export async function keepStepOutput(artifacts: string | undefined, itemId: string, executionId: string | null, output: { stdout: string; stderr: string } | null): Promise<void> {
  if (output) await keepScriptLog(artifacts, itemId, executionId, `${output.stdout}${output.stderr ? `\n${output.stderr}` : ""}`);
}
