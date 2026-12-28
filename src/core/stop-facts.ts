// What Conveyor or an agent knew about a stop when it happened (#1091): a kind and the facts that kind needs, kept with the
// stop's journaled detail. The owner's explanation is built from them deterministically, without the Operator. A stop recorded
// before this existed has none, and its explanation stays the fixed fallback.

import { z } from "zod";

/** One option an agent offers for its stop: what it is and what it does, the choice the owner makes. */
export const agentStopOptionSchema = z.object({
  // Bounded so the owner's choice, which is written out as one conversation message, always fits it.
  label: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(2_500),
  recommended: z.boolean(),
  recommendedReason: z.string().nullable().default(null),
  /** What choosing it does: the stopped agent runs again with it, the item goes back to an earlier stage, or it is paused. */
  action: z.enum(["retry", "return", "pause"]).optional(),
  stage: z.string().nullable().optional(),
}).strict();
export type AgentStopOption = z.output<typeof agentStopOptionSchema>;

export const stopFactsSchema = z.discriminatedUnion("kind", [
  /** The stage's exit gate sent the item back `maxReturns` times; `lastFailure` is what sent it back last. */
  z.object({ kind: z.literal("return-limit"), maxReturns: z.number().int().nonnegative(), lastFailure: z.string() }).strict(),
  /** Required CI checks that failed again on their automatic rerun. */
  z.object({ kind: z.literal("ci-rerun-failed"), checks: z.array(z.string()).min(1) }).strict(),
  /** Known flaky tests (display names) that still fail with the reruns spent. */
  z.object({ kind: z.literal("flaky-tests"), tests: z.array(z.string()).min(1) }).strict(),
  /** A script step's container record showed a memory kill; `memory` is the job's limit as configured and `peak` the recorded highest use, each null when not known. */
  z.object({ kind: z.literal("out-of-memory"), memory: z.string().nullable(), peak: z.string().nullable().optional() }).strict(),
  /** The stage failed outside its tasks `attempts` times in a row. */
  z.object({ kind: z.literal("repeated-failures"), attempts: z.number().int().positive(), lastError: z.string() }).strict(),
  /** GitHub stayed unavailable since `since` for longer than the wait limit. */
  z.object({ kind: z.literal("github-outage"), since: z.string(), lastError: z.string() }).strict(),
  /** A stage script kept reporting a temporary failure since `since` for longer than the wait limit. */
  z.object({ kind: z.literal("script-temporary"), since: z.string(), lastError: z.string() }).strict(),
  /** A stage script ran and failed: its error with what it wrote. */
  z.object({ kind: z.literal("script-failed"), output: z.string() }).strict(),
  /** A task, an exhausted retry or a stop route failed with this message. */
  z.object({ kind: z.literal("failure"), message: z.string() }).strict(),
  /** The agent that stopped the item said why and what could be done. */
  z.object({ kind: z.literal("agent"), cause: z.string(), options: z.array(agentStopOptionSchema).min(2).max(4), sentBack: z.string().optional() }).strict(),
  /** The agent that stopped the item said why, without options. */
  z.object({ kind: z.literal("agent-reason"), cause: z.string(), sentBack: z.string().optional() }).strict(),
]);
export type StopFacts = z.output<typeof stopFactsSchema>;

/** The facts as stored, or null when what was stored is not a valid record. */
export function parseStopFacts(value: unknown): StopFacts | null {
  const parsed = stopFactsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
