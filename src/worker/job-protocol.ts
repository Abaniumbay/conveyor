// A script or an agent run as a job on a worker's connection. The coordinator opens one stream per step of it: the job itself, its code
// (`code-exchange.ts`), what to run, and the run. The run's stream can be opened again after a lost connection; its
// output goes on where it stopped.

import path from "node:path";

import { z } from "zod";

import { imageSettingsSchema } from "../config/image-settings";
import { serviceNameSchema } from "../config/service-settings";
import { TRANSFER_ID } from "../workspace/transfer";

export const OPEN_JOB = "job.open";
export const PREPARE_JOB = "job.prepare";
export const PREPARE_AGENT = "job.prepare-agent";
export const RUN_JOB = "job.run";
export const RETURN_FILES = "job.files";
/** Asks a worker, outside any job, which image its engine selects under a reference; a worker that predates it resets the stream. */
export const IMAGE_ID = "image.id";
/** Asks a worker, outside any job, to check an environment: a probe container of the job's image, sandbox and network policy. A worker that predates it resets the stream. */
export const PREFLIGHT = "env.preflight";

/** Output a script may write, both streams together. */
export const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Output of an agent run: its whole event stream. */
export const MAX_AGENT_OUTPUT_BYTES = 512 * 1024 * 1024;
/** The script and its declared files; also all private files of an agent run together. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The part of the output one message announces. */
export const OUTPUT_CHUNK = 64 * 1024;

const count = z.number().int().nonnegative();
const job = z.string().regex(TRANSFER_ID);
/** A file of the working folder, by its place in it. */
export const inside = z.string().min(1).max(4_096).refine((value) => !path.isAbsolute(value) && path.normalize(value) === value && value.split("/")[0] !== "..", "must lie in the working folder");
/** A path in the container. */
const target = z.string().max(4_096).refine((value) => path.isAbsolute(value) && path.normalize(value) === value, "must be an absolute path");
/** A file sent beside the code: its size, and whether it may be run as a program. */
const sent = { bytes: count.max(MAX_FILE_BYTES), executable: z.boolean() };
export type SentFile = { bytes: number; executable: boolean };

export const openSchema = z.object({ job, lease: z.string().min(1).max(100) }).strict();
export const readySchema = z.object({ ready: z.literal(true) }).strict();

const image = imageSettingsSchema.extend({ reference: z.string().max(1_000).regex(/^[A-Za-z0-9][^\s]*$/) });
const hosts = z.array(z.string().min(1).max(255)).max(1_000);
/** What the container gets at most: bytes of memory and CPUs. */
const resources = z.object({ memory: count.positive().optional(), cpus: z.number().positive().optional() }).strict();
const graceMs = count.max(10 * 60_000);

const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(255);
const variables = z.record(variableName, z.string().max(100_000));
const servicePort = z.number().int().min(1).max(65_535);
/** A service of the job, which starts in the job's pod: what #948's service says, with durations in milliseconds and memory in bytes. */
const serviceSchema = z.object({
  name: serviceNameSchema,
  image,
  ports: z.array(servicePort).max(100).refine((ports) => new Set(ports).size === ports.length, "must not repeat a port"),
  environment: variables,
  readiness: z.object({
    command: z.array(z.string().min(1).max(4_096)).min(1).max(100),
    intervalMs: z.number().int().positive().max(24 * 3_600_000),
    timeoutMs: z.number().int().positive().max(24 * 3_600_000),
  }).strict(),
  resources: resources.optional(),
  values: variables,
}).strict();
/** The services of a job: a name and a port belong to one service. A coordinator that sends none is an older one. */
const services = z.array(serviceSchema).max(20).default([]).superRefine((list, context) => {
  const names = new Set<string>();
  const ports = new Set<number>();
  for (const [index, service] of list.entries()) {
    if (names.has(service.name)) context.addIssue({ code: "custom", path: [index, "name"], message: "must not repeat a service" });
    names.add(service.name);
    for (const port of service.ports) {
      if (ports.has(port)) context.addIssue({ code: "custom", path: [index, "ports"], message: `the port ${port} belongs to another service` });
      ports.add(port);
    }
  }
});

/** What to run, without a path of either machine: the worker decides what is mounted from where. */
export const scriptSpecSchema = z.object({
  job,
  key: z.string().regex(/^[a-z0-9]{1,64}$/),
  image,
  interpreter: z.array(z.string().min(1)).max(100),
  script: z.union([z.object({ inside }).strict(), z.object({ name: z.string().min(1).max(255).refine((value) => path.basename(value) === value && value !== ".." && value !== "."), ...sent }).strict()]),
  /** The declared files, read-only. The bytes of the script and of these follow in this order. */
  files: z.array(z.union([z.object({ inside }).strict(), z.object({ target, ...sent }).strict()])).max(1_000),
  environment: z.record(z.string(), z.string()),
  /** The only hosts the script reaches; null: it has no network. */
  httpsHosts: hosts.nullable(),
  cache: z.object({ volume: z.string().regex(/^conveyor-cache-[0-9a-f]{64}$/), target }).strict().nullable(),
  resources,
  services,
  graceMs,
}).strict();
export type ScriptSpec = z.output<typeof scriptSpecSchema>;
/** What a coordinator sends: `services` is left out when the job lists none, so an older worker still reads the job. */
export type ScriptSpecInput = z.input<typeof scriptSpecSchema>;

const port = z.number().int().min(1).max(65_535);
const programName = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
/**
 * An agent run. Its private folders and files appear in the container where they lie on the coordinator, because the
 * harness's arguments and configuration name them there. The bytes of `files` follow, then the private files.
 */
export const agentSpecSchema = z.object({
  job,
  image,
  /** The harness the worker starts, its own installation, with these arguments. */
  harness: z.string().min(1).max(40),
  releaseManifest: inside.nullable(),
  arguments: z.array(z.string()).max(1_000),
  environment: z.record(z.string(), z.string()),
  /** Whether the run may change the working folder. */
  writable: z.boolean(),
  home: target,
  scratch: target,
  result: target.nullable(),
  /** Where it gets an empty folder of its own, gone with the job. */
  emptyFolders: z.array(target).max(100),
  /** Folders of the working folder it may write although the working folder is read-only: each is backed by a folder of the job, gone with it. */
  writableFolders: z.array(inside).max(100).default([]),
  /** Files it may only read. */
  files: z.array(z.object({ target, ...sent }).strict()).max(100),
  /** The commands of its MCP servers, by name. */
  programs: z.record(programName, z.string().min(1).max(4_096)),
  httpsHosts: hosts,
  controlPlaneHosts: hosts,
  /** The ports at which it finds Conveyor's tools and the credential relay; both lead back to the coordinator. */
  mcpPort: port.nullable(),
  relay: z.object({ port, placeholder: z.string().min(1).max(200) }).strict().nullable(),
  resources,
  services,
  graceMs,
}).strict();
export type AgentSpec = z.output<typeof agentSpecSchema>;
/** What a coordinator sends: `writableFolders` and `services` are left out when none are named, so an older worker still reads the job. */
export type AgentSpecInput = z.input<typeof agentSpecSchema>;

/** The pod's setup as a compose-style file, which the coordinator keeps with the run's files. */
export const composeSchema = z.object({ pod: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/), document: z.string().max(1024 * 1024) }).strict();
/** `image`: the id of the image the engine selected for the job, when it could tell; a worker that predates it leaves it out. */
export const preparedScriptSchema = z.object({ engine: z.string().min(1).max(40), compose: composeSchema.optional() }).strict();
/** Asks which image the engine selects for a reference, prepared under a pull policy as a job's own preparation would. */
export const imageRequestSchema = z.object({ reference: image.shape.reference, pull: image.shape.pull.optional(), platform: image.shape.platform.optional() }).strict();
/** `id`: the image's id, or null when the engine holds none under that reference. */
export const imageAnswerSchema = z.object({ id: z.string().min(1).max(200).nullable() }).strict();
export const preparedSchema = z.union([
  preparedScriptSchema,
  /** Commands that neither the worker nor the image has; nothing was started. */
  z.object({ missing: z.array(z.string()).min(1) }).strict(),
]);

/** Asks for private files of a run that ended: those at these paths, then the visible ones of its home. */
export const returnFilesSchema = z.object({ job, paths: z.array(z.object({ root: z.enum(["home", "result"]), path: z.union([inside, z.literal(".")]) }).strict()).max(100) }).strict();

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
  /** `processLimit`: its container reached this process limit during the run; sent only for a run that ended non-zero. `memoryKilled`: its container killed a process of it for exceeding the container's memory limit, whatever the exit code; sent only then. `memoryPeak`: the highest memory use in bytes the container recorded; sent only together with `memoryKilled`, and absent when none was recorded or the worker is older. `shellMissing`: the run ended non-zero and its container never wrote the capture its command wrapper writes when it ends; sent only then. */
  z.object({ exit: z.number().int(), processLimit: z.number().int().positive().optional(), memoryKilled: z.literal(true).optional(), memoryPeak: z.number().int().positive().optional(), shellMissing: z.literal(true).optional() }).strict(),
]);

export const commandName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/);
/** A host the probe can try: a bare name, no scheme or path. */
export const probeHost = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/);
/**
 * What a preflight probes in a container started like a job's own (its image, resources, network policy and services), over an empty
 * working folder. `timeoutMs` bounds all of it on the worker: what is left is removed when it passes.
 */
export const preflightRequestSchema = z.object({
  key: z.string().regex(/^[a-z0-9]{1,64}$/),
  image,
  httpsHosts: hosts.nullable(),
  resources,
  commands: z.array(commandName).max(200),
  hosts: z.array(probeHost).max(100),
  /** The harness an agent environment starts, by type; null for a script. */
  harness: z.string().min(1).max(40).nullable(),
  /** The launch the probe runs through: an agent environment's own, or (absent) a script step's. A worker that predates it resets the stream. */
  launch: z.literal("agent").optional(),
  /** Whether the agent run this stands for may write its working folder. */
  writable: z.boolean().optional(),
  services,
  timeoutMs: z.number().int().positive().max(10 * 60_000),
  graceMs,
}).strict();
export type PreflightRequest = z.output<typeof preflightRequestSchema>;
export type PreflightRequestInput = z.input<typeof preflightRequestSchema>;

/** What the probe saw. `image` and `sandbox` say where it stopped: the later ones are absent when an earlier one failed. */
export const preflightAnswerSchema = z.object({
  /** The id of the image the engine selected, when it could tell. */
  imageId: z.string().max(200).nullable(),
  image: z.union([z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), message: z.string().max(2_000), unbuilt: z.boolean() }).strict()]),
  sandbox: z.union([z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), message: z.string().max(2_000) }).strict()]),
  /** The services that did not become ready; the ones not listed here did. */
  servicesFailed: z.array(z.string().max(100)).max(20),
  git: z.boolean(),
  commands: z.record(z.string(), z.union([z.object({ found: z.literal(false) }).strict(), z.object({ found: z.literal(true), version: z.string().max(500) }).strict()])),
  /** Whether each host accepted a connection; absent for all when the image has no program to try one. */
  hosts: z.record(z.string(), z.boolean()).nullable(),
  harness: z.object({ startable: z.boolean() }).strict().nullable(),
}).strict();
export type PreflightAnswer = z.output<typeof preflightAnswerSchema>;
