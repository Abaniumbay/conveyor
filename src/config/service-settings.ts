import { z } from "zod";

import { parseDuration } from "./duration";
import { resourcesSchema } from "./resources";

const duration = z.union([z.number().int().positive(), z.string().min(1)]).transform((value, context) => {
  try {
    return parseDuration(value);
  } catch (error) {
    context.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
    return z.NEVER;
  }
});

/** A service's name: what a stage's or step's `settings.services` lists. */
export const serviceNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/, "must be a plain service name (letters, digits, _ and -)");

/** How a run knows a service is ready: the command is retried every `interval` until it succeeds or `timeout` passes. */
const readinessSchema = z
  .object({
    command: z.array(z.string().min(1)).min(1),
    interval: duration.prefault("1s"),
    timeout: duration,
  })
  .strict();

/** A service the repository declares for the runs of its steps. */
export const serviceSchema = z
  .object({
    image: z.object({ reference: z.string().min(1), pull: z.enum(["missing", "always"]).optional(), platform: z.enum(["linux/amd64", "linux/arm64"]).optional() }).strict(),
    /** Container ports, reached by the run on 127.0.0.1:<port>. */
    ports: z
      .array(z.number().int().min(1).max(65_535))
      .default([])
      .refine((ports) => new Set(ports).size === ports.length, "must not repeat a port"),
    environment: z.record(z.string().min(1), z.string()).default({}),
    readiness: readinessSchema,
    resources: resourcesSchema.optional(),
    /** Variables passed into the run's environment by name. */
    values: z.record(z.string().min(1), z.string()).default({}),
  })
  .strict();
export type ServiceConfig = z.output<typeof serviceSchema>;

/** The services of a repository, by name. */
export const servicesSchema = z.record(serviceNameSchema, serviceSchema);

/** The names a stage or step lists in `settings.services`. */
export const serviceListSchema = z.array(serviceNameSchema).refine((names) => new Set(names).size === names.length, "must not list a name twice");
