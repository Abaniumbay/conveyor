import { parseGateReference, resolveGateFile } from "../../src/gates/files";
import type { GateResult } from "../../src/gates/runtime";

/**
 * A stand-in for the gate runtime's container, for tests of what a gate decides or of the pipeline around it: it imports
 * the gate file in this process and checks the answer as the runtime does. The container launch itself (the mounts, no
 * network, no variables, the time limit) is tested against the fake and the real engines, never here.
 */
export class InProcessGates {
  constructor(private readonly roots: readonly string[]) {}

  async evaluate(reference: string, context: unknown, withValue: Record<string, unknown>): Promise<GateResult> {
    const parsed = parseGateReference(reference);
    if (!parsed) return { kind: "error", message: `${reference} is not <file>#<function>` };
    const located = resolveGateFile(this.roots, parsed.file);
    if (!located.ok) return { kind: "error", message: located.error };
    try {
      const module = (await import(located.file)) as Record<string, unknown>;
      if (!Object.hasOwn(module, parsed.fn)) return { kind: "error", message: `function ${parsed.fn} is not exported by ${parsed.file}` };
      const gate = module[parsed.fn];
      if (typeof gate !== "function") return { kind: "error", message: `${parsed.fn} exported by ${parsed.file} is not a function` };
      const returned: unknown = await gate(structuredClone(context), structuredClone(withValue));
      const answer = returned as Record<string, unknown> | null | undefined;
      const valid = typeof answer === "object" && answer !== null && !Array.isArray(answer) && typeof answer.pass === "boolean"
        && Object.keys(answer).every((key) => key === "pass" || key === "message") && (answer.message === undefined || typeof answer.message === "string");
      if (!valid) return { kind: "error", message: `returned ${returned === undefined ? "nothing" : JSON.stringify(returned)} instead of { pass: boolean, message?: string }` };
      return { kind: answer.pass ? "passed" : "failed", message: (answer.message as string | undefined) ?? "" };
    } catch (error) {
      return { kind: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }
}
