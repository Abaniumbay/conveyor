import { z } from "zod";

import { optionCountError } from "../core/stop-explanation";
import { agentStopOptionSchema } from "../core/stop-facts";

const usageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().default(0),
    outputTokens: z.number().int().nonnegative().default(0),
    cachedTokens: z.number().int().nonnegative().default(0),
  })
  .strict();

const costSchema = z
  .object({
    amount: z.number().nonnegative(),
    currency: z.string().trim().length(3).default("USD"),
    source: z.enum(["reported", "calculated", "unavailable"]),
  })
  .strict();

const artifactSchema = z
  .object({
    name: z.string().trim().min(1),
    path: z.string().min(1),
    mediaType: z.string().min(1).optional(),
  })
  .strict();

/** A failing agent's account of why it stopped and the choices the owner has; the options follow the rules the Operator's explanation follows. */
const stopExplanationSchema = z
  .object({
    cause: z.string().trim().min(1),
    options: z.array(agentStopOptionSchema),
  })
  .strict()
  .superRefine((explanation, context) => {
    const problem = optionCountError(explanation.options);
    if (problem !== null) context.addIssue({ code: "custom", path: ["options"], message: problem });
  });

export type StopExplanationResult = z.output<typeof stopExplanationSchema>;

export const producerResultSchema = z
  .object({
    version: z.literal(1),
    outcome: z.enum(["success", "failure"]),
    status: z.string().trim().min(1),
    summary: z.string().trim().min(1),
    reason: z.string().trim().min(1).nullable().default(null),
    metrics: z.record(z.string(), z.unknown()).default({}),
    sessionId: z.string().min(1).nullable().optional(),
    usage: usageSchema.optional(),
    cost: costSchema.optional(),
    artifacts: z.array(artifactSchema).default([]),
    stopExplanation: stopExplanationSchema.nullable().optional(),
  })
  .strict()
  .superRefine((result, context) => {
    if (result.outcome === "failure" && result.reason === null) {
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message: "a failed result requires a reason",
      });
    }
  });

export type ProducerResult = z.output<typeof producerResultSchema>;
export type Artifact = z.output<typeof artifactSchema>;

export interface RunEnvelope {
  stageResult: {
    outcome: ProducerResult["outcome"];
    status: string;
    summary: string;
    reason: string | null;
    metrics: Record<string, unknown>;
    /** A failing agent's cause and options for the owner; absent when it gave none. */
    stopExplanation?: StopExplanationResult | null;
  };
  sessionId: string | null;
  /** `outputExact` false: the output count is partial (a run without a final event); absent means exact. */
  usage: z.output<typeof usageSchema> & { outputExact?: boolean };
  cost: z.output<typeof costSchema>;
  durationMs: number;
  exitCode: number;
  artifacts: Artifact[];
  stderr: string;
  /** A completed run's non-fatal teardown failure, retained separately from its stage result. */
  cleanupError?: string;
}

export const EMPTY_USAGE: RunEnvelope["usage"] = {
  inputTokens: 0,
  outputTokens: 0,
  cachedTokens: 0,
};

export const UNAVAILABLE_COST: RunEnvelope["cost"] = {
  amount: 0,
  currency: "USD",
  source: "unavailable",
};

/** The stop explanation of a result as a field to spread into a stage result: absent when the agent gave none. */
export function stopExplanationField<T>(value: { stopExplanation?: T }): { stopExplanation?: NonNullable<T> } {
  return value.stopExplanation ? { stopExplanation: value.stopExplanation as NonNullable<T> } : {};
}
