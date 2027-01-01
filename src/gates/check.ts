// What `conveyor config check` says about function gates: each one names a file inside the scripts
// folder that exports the function. It reads the files without running them.

import type { ConveyorConfig } from "../config/load";
import { exportedNames, gateRoots, parseGateReference, resolveGateFile } from "./files";

/** One line per function gate that cannot be used, naming the repository, stage and gate id. */
export async function gateFileErrors(config: ConveyorConfig, home: string): Promise<string[]> {
  const roots = gateRoots(home);
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const plan of config.plans) {
    for (const stage of plan.stages) {
      if (stage.skipped) continue;
      for (const entry of [...(stage.enterGate ?? []), ...stage.exitGate]) {
        if (entry.gate === undefined) continue;
        const key = `${stage.id}\0${entry.id}\0${entry.gate}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const where = `stage "${stage.id}", gate "${entry.id}" (${entry.gate})`;
        const parsed = parseGateReference(entry.gate);
        if (!parsed) {
          errors.push(`${where}: is not <file>#<function>`);
          continue;
        }
        const located = resolveGateFile(roots, parsed.file);
        if (!located.ok) {
          errors.push(`${where}: ${located.error}`);
          continue;
        }
        const names = await exportedNames(located.file);
        if (names === null) errors.push(`${where}: ${parsed.file} cannot be read`);
        else if (!names.includes(parsed.fn)) errors.push(`${where}: ${parsed.file} does not export ${parsed.fn}`);
      }
    }
  }
  return errors;
}
