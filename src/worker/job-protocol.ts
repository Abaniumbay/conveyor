// A script job on a worker's connection. The coordinator opens one stream per step of it: the job itself, its code
// (`code-exchange.ts`), what to run, and the run. The run's stream can be opened again after a lost connection; its
// output goes on where it stopped.

import path from "node:path";

import { z } from "zod";

import { imageSettingsSchema } from "../config/image-settings";
import { TRANSFER_ID } from "../workspace/transfer";

export const OPEN_JOB = "job.open";
export const PREPARE_JOB = "job.prepare";
export const RUN_JOB = "job.run";

/** Output a script may write, both streams together. */
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** The script and its declared files. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The part of the output one message announces. */
export const OUTPUT_CHUNK = 64 * 1024;

const count = z.number().int().nonnegative();
const job = z.string().regex(TRANSFER_ID);
/** A file of the working folder, by its place in it. */
const inside = z.string().min(1).max(4_096).refine((value) => !path.isAbsolute(value) && path.normalize(value) === value && value.split("/")[0] !== "..", "must lie in the working folder");
/** A path in the container. */
const target = z.string().max(4_096).refine((value) => path.isAbsolute(value) && path.normalize(value) === value, "must be an absolute path");
/** A file sent beside the code: its size, and whether it may be run as a program. */
const sent = { bytes: count.max(MAX_FILE_BYTES), executable: z.boolean() };
export type SentFile = { bytes: number; executable: boolean };

export const openSchema = z.object({ job, lease: z.string().min(1).max(100) }).strict();
export const readySchema = z.object({ ready: z.literal(true) }).strict();

/** What to run, without a path of either machine: the worker decides what is mounted from where. */
export const scriptSpecSchema = z.object({
  job,
  key: z.string().regex(/^[a-z0-9]{1,64}$/),
  image: imageSettingsSchema.extend({ reference: z.string().max(1_000).regex(/^[A-Za-z0-9][^\s]*$/) }),
  interpreter: z.array(z.string().min(1)).max(100),
  script: z.union([z.object({ inside }).strict(), z.object({ name: z.string().min(1).max(255).refine((value) => path.basename(value) === value && value !== ".." && value !== "."), ...sent }).strict()]),
  /** The declared files, read-only. The bytes of the script and of these follow in this order. */
  files: z.array(z.union([z.object({ inside }).strict(), z.object({ target, ...sent }).strict()])).max(1_000),
  environment: z.record(z.string(), z.string()),
  /** The only hosts the script reaches; null: it has no network. */
  httpsHosts: z.array(z.string().min(1).max(255)).max(1_000).nullable(),
  cache: z.object({ volume: z.string().regex(/^conveyor-cache-[0-9a-f]{64}$/), target }).strict().nullable(),
  /** What the container gets at most: bytes of memory and CPUs. */
  resources: z.object({ memory: count.positive().optional(), cpus: z.number().positive().optional() }).strict(),
  graceMs: count.max(10 * 60_000),
}).strict();
export type ScriptSpec = z.output<typeof scriptSpecSchema>;
export const preparedSchema = z.object({ engine: z.string().min(1).max(40) }).strict();

const stop = z.enum(["terminate", "kill"]);
export type StopRequest = z.output<typeof stop>;
/** Starts the process with the `input` bytes that follow, unless it already runs, and asks for its output from `from` on. */
export const runSchema = z.object({ job, input: count.nullable(), from: z.object({ stdout: count, stderr: count }).strict() }).strict();
export const stopSchema = z.object({ stop }).strict();

/** What the run's stream carries back: the bytes of `stdout` or `stderr` follow their message. */
export const outputSchema = z.union([
  z.object({ started: z.literal(true) }).strict(),
  z.object({ stdout: count.max(OUTPUT_CHUNK) }).strict(),
  z.object({ stderr: count.max(OUTPUT_CHUNK) }).strict(),
  /** The process ended and its container is gone. */
  z.object({ exit: z.number().int() }).strict(),
]);
