import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { agentGrantableTools } from "../mcp/tools";
import { agentToolchainPathsSchema } from "../isolation/toolchain-paths";
import { agentEgressSchema, validateHttpsHosts } from "../isolation/egress-policy";
import { FINDING_PRIORITIES } from "../engine/finding-types";
import { DEFAULT_RUN_ENVIRONMENT, environmentSettingsSchema, type EnvironmentSettings } from "../isolation/run-environment";
import { AGENT_DENIED_TOOLS, canonicalToolName } from "../tasks/aliases";

import type { Route } from "../tasks/contract";

import { accessSettingsShape, homePathSchema } from "./access-settings";
import { imageSettingsSchema } from "./image-settings";
import { removedPlacementSchema } from "./removed-placement";
import { cpusSchema, memorySchema, resourcesSchema } from "./resources";
import { baseTestsSettingsSchema } from "./base-tests-settings";
import { requirementsSchema } from "./requirements";
import { serviceListSchema, servicesSchema } from "./service-settings";
import { packageCacheSettingsSchema } from "./package-cache-settings";
import { parseDuration } from "./duration";
import { EVENT_CLASSES } from "../events/catalogue";
import { coordinatorUrl, MISSED_HEARTBEATS, WORKER_PATH } from "../worker/protocol";

const durationSchema = z
  .union([z.number().int().positive(), z.string().min(1)])
  .transform((value, context) => {
    try {
      return parseDuration(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : String(error),
      });
      return z.NEVER;
    }
  });

/** Deliveries newer than this may still be redelivered, so their record must outlive it. */
export const REDELIVERY_WINDOW_MS = 24 * 60 * 60_000;

export const absolutePathSchema = z
  .string()
  .min(1)
  .refine((value) => value.startsWith("/"), "must resolve to an absolute path");

export const identifierSchema = z.string().trim().min(1).max(100);

const retrySchema = z
  .object({
    infrastructureAttempts: z.number().int().nonnegative().default(5),
    usageLimitAttempts: z
      .union([z.number().int().nonnegative(), z.literal("unlimited")])
      .default("unlimited"),
    minBackoff: durationSchema.prefault("30s"),
    maxBackoff: durationSchema.prefault("30m"),
  })
  .strict()
  .prefault({});

/** A duration, or "unlimited" which normalises to null. */
const waitTimeoutSchema = z.union([z.literal("unlimited"), durationSchema]).transform((value) =>
  value === "unlimited" ? null : value,
);

/** An event sink: `jsonl` appends each event as one JSON line to `path`, rotated like the service log. */
const eventSinkSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("jsonl"),
    path: absolutePathSchema,
    /** Which classes of event the sink receives; traces are left out by default. */
    classes: z.array(z.enum(EVENT_CLASSES)).nonempty().default(["fact", "ingest"]),
    /** Whether events that may carry user-written text (titles, bodies, comments) are delivered. */
    includeContent: z.boolean().default(false),
  }).strict(),
]);

/** A value home-expanded like a path when it starts with ~/, kept as is otherwise (environment values). */
const homeExpandedSchema = z
  .string()
  .transform((value) => (value === "~" || value.startsWith("~/") ? path.join(homedir(), value.slice(1)) : value));

const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * A level's definition of an MCP server (a code index, say) an agent may use beside Conveyor's own:
 * the fields it sets. A level above may define the rest, so no field has a default here; the
 * resolved server must have a `command`.
 */
const mcpServerFieldsSchema = z
  .object({
    command: z.string().min(1).optional(),
    /** `{workspace}` is replaced with the run's worktree path. */
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), homeExpandedSchema).superRefine((env, context) => {
      for (const name of Object.keys(env)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) context.addIssue({ code: "custom", path: [name], message: "must be a valid environment variable name" });
      }
    }).optional(),
    startupTimeoutSec: z.number().positive().optional(),
    /**
     * The only tools the agent may call on this server. A server runs outside the agent's sandbox, so
     * limit it to what the agent's access allows (lookups only for a read-only agent). Absent: all.
     */
    enabledTools: z.array(z.string().min(1)).min(1).optional(),
    /**
     * The tools a read-only agent may call on this server, instead of `enabledTools`. A read-only
     * agent gets no server without it. Defined above agent level only.
     */
    readOnlyTools: z.array(z.string().min(1)).min(1).optional(),
    /**
     * Patterns for files the server writes inside the worktree (caches, project files). Conveyor adds
     * them to the repository's local git exclude before the agent runs, so they are never committed
     * and never count as uncommitted changes.
     */
    gitExclude: z.array(z.string().min(1)).optional(),
    /**
     * Folders of the worktree (relative paths) the server may write in every run, also when the agent's
     * worktree is read-only; nothing else of a read-only worktree becomes writable. What the server
     * writes there is excluded from Git as `gitExclude` is. A read-only agent gets them only with the
     * server (so with `readOnlyTools`).
     */
    // As `toolchainPaths`: a value that is not a list becomes an invalid entry reported at this key.
    writableFolders: z
      .preprocess(listOrInvalidEntry, z.array(z.string().min(1).superRefine(writableFolderIssue)))
      .optional(),
    /**
     * Directories the server's command needs (its install, say), readable read-only inside the sandbox
     * of the runs that resolve this server and of no other run. Refused where `agentToolchainPaths` is.
     */
    // A value that is not a list becomes an invalid entry: the union below reports a type error at the
    // server, not at this key, but it reports an entry's own error at the entry.
    toolchainPaths: z
      .preprocess((value) => (Array.isArray(value) ? value : [""]), z.array(z.string().min(1).refine((entry) => path.isAbsolute(entry), "must be an absolute path")))
      .optional(),
  })
  .strict();
export type McpServerFields = z.infer<typeof mcpServerFieldsSchema>;
/** A value that is not a list, as a list with one invalid entry, so the error is reported at the field. */
function listOrInvalidEntry(value: unknown): unknown {
  return Array.isArray(value) ? value : [""];
}
/** Why a `writableFolders` entry cannot be a folder inside the worktree, as a custom issue message. */
function writableFolderIssue(entry: string, context: z.RefinementCtx): void {
  if (path.posix.isAbsolute(entry) || path.win32.isAbsolute(entry)) {
    context.addIssue({ code: "custom", message: `${entry}: must be relative to the worktree` });
    return;
  }
  const normal = path.posix.normalize(entry.replaceAll("\\", "/"));
  if (normal === "." || normal === "./") context.addIssue({ code: "custom", message: `${entry}: must not be the worktree root` });
  else if (normal === ".." || normal.startsWith("../")) context.addIssue({ code: "custom", message: `${entry}: must stay inside the worktree` });
}

/** What a level writes for a server: its fields, or `false` to remove it from the runs below. */
export type McpServerEntry = false | McpServerFields;

/** `false`, or the fields. */
const mcpServerEntrySchema = z.union([z.literal(false), mcpServerFieldsSchema]);

/**
 * A server entry is `false` or an object, so a wrong field of it is reported as "Invalid input" at the
 * server: name the field's own issue and path instead.
 */
export function fieldIssues<T extends { code: string; path: PropertyKey[]; message: string }>(issues: readonly T[]): T[] {
  return issues.flatMap((issue) => {
    const fields = issue.code === "invalid_union" && issue.path[issue.path.length - 2] === "mcpServers" ? (issue as unknown as { errors?: T[][] }).errors?.[1] : undefined;
    if (!fields?.some((field) => field.path.length > 0)) return [issue];
    return fieldIssues(fields.map((field) => ({ ...field, path: [...issue.path, ...field.path] })));
  });
}

/** The `mcpServers` of a level, keyed by server name. */
export const mcpServersSchema = z.record(z.string(), mcpServerEntrySchema).superRefine((servers, context) => {
  for (const name of Object.keys(servers)) {
    if (name === "conveyor") {
      context.addIssue({ code: "custom", path: [name], message: "conveyor is reserved for Conveyor's own server" });
    } else if (!MCP_SERVER_NAME.test(name)) {
      context.addIssue({ code: "custom", path: [name], message: "must be a plain server name (letters, digits, _ and -)" });
    }
  }
});
export type McpServers = z.infer<typeof mcpServersSchema>;

/** A `settings` block below the root: repositories and native stages. */
const levelSettingsSchema = z
  .object({ environment: environmentSettingsSchema.default({}), mcpServers: mcpServersSchema.optional(), image: imageSettingsSchema.optional(), placement: removedPlacementSchema.optional(), resources: resourcesSchema.optional(), ...accessSettingsShape })
  .strict()
  .prefault({});

/** A native stage's `settings`: the level settings and the services its steps use. */
const stageSettingsSchema = z
  .object({ ...levelSettingsSchema.unwrap().shape, services: serviceListSchema.optional() })
  .strict()
  .prefault({});

/** A repository's `settings`: the level settings, its own package cache and its base-test run. */
const repositorySettingsSchema = z
  .object({ ...levelSettingsSchema.unwrap().shape, agentImage: imageSettingsSchema.optional(), packageCache: packageCacheSettingsSchema.optional(), baseTests: baseTestsSettingsSchema.optional() })
  .strict()
  .prefault({});

const settingsSchema = z
  .object({
    /** The variables every run starts with; the repository, stage, harness, agent and script add to them. */
    environment: environmentSettingsSchema.default(() => ({ ...DEFAULT_RUN_ENVIRONMENT })),
    /** The MCP servers every run starts; the repository, stage, harness and agent change or remove them. */
    mcpServers: mcpServersSchema.optional(),
    /** The container image of sandboxed script steps; the repository, stage and step may name another. */
    image: imageSettingsSchema.optional(),
    /** The container image of agent runs; without it they use `image`. A repository may name another. */
    agentImage: imageSettingsSchema.optional(),
    /** Removed: every run goes to a worker. */
    placement: removedPlacementSchema.optional(),
    /** The memory and CPUs of a containerized script step; the repository, stage and step may say otherwise. */
    resources: resourcesSchema.optional(),
    /** The engine that runs container images; only the root names it, and it has no default. */
    containerRuntime: z.object({ engine: z.enum(["docker", "podman"]), ociRuntime: z.string().optional() }).strict().optional(),
    ...accessSettingsShape,
    runners: z.number().int().positive().default(1),
    database: absolutePathSchema,
    logs: absolutePathSchema,
    workspaces: absolutePathSchema,
    artifacts: absolutePathSchema,
    reconcileInterval: durationSchema.prefault("5m"),
    feedbackCycles: z.number().int().nonnegative().default(2),
    labelPrefix: identifierSchema.default("conveyor"),
    interruptGrace: durationSchema.prefault("10s"),
    retries: retrySchema,
    maxReturns: z.number().int().nonnegative().default(5),
    /** Whether a `blocked` agent result that rests only on unfinished work the pipeline can address continues through a `return` (within `maxReturns`) instead of stopping. It needs `web.steering`. */
    continueBlockedWork: z.boolean().optional(),
    /** The share of merged items that should reach their merge without a stop, in percent; the Reports page shows it beside the measured share. */
    stopFreeTarget: z.number("must be a number from 0 to 100").min(0, "must be a number from 0 to 100").max(100, "must be a number from 0 to 100").default(90),
    /** Which review finding priorities send an item back to implementation: P1 always does. */
    reviewPriorities: z
      .object({
        /** The first review rounds that use `blockEarly`; later rounds use `blockLater`. */
        earlyRounds: z.number().int("must be a non-negative integer").nonnegative("must be a non-negative integer").default(3),
        blockEarly: z.array(z.enum(FINDING_PRIORITIES)).default(["P1", "P2"]),
        blockLater: z.array(z.enum(FINDING_PRIORITIES)).default(["P1"]),
      })
      .strict()
      .prefault({}),
    /** Input tokens (cached included) above which a finished agent run posts a warning; the run is never stopped. */
    agentRunTokenWarning: z.number().int().positive().default(15_000_000),
    /** Children whose dependsOn chain is longer than this get a conversation warning; it never blocks. */
    dependencyChainWarning: z.number().int().positive().default(3),
    taskDefaults: z
      .object({
        wait: z
          .object({
            timeout: waitTimeoutSchema.prefault("30m"),
            poll: durationSchema.prefault("1m"),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({})
      .transform(({ wait }) => ({ wait: { timeoutMs: wait.timeout, pollMs: wait.poll } })),
    history: z
      .object({ contextSummaryBytes: z.number().int().positive().default(65536) })
      .strict()
      .prefault({}),
    /**
     * How long run events (agent transcripts, tool calls) and non-home per-run artifacts of closed,
     * done items are kept. Terminal private homes are reclaimed independently.
     */
    retention: z
      .object({
        runHistory: waitTimeoutSchema.prefault("unlimited"),
        artifacts: waitTimeoutSchema.prefault("unlimited"),
        /** How long stored webhook deliveries are kept; never shorter than the redelivery window. */
        webhookDeliveries: durationSchema
          .refine((ms) => ms >= REDELIVERY_WINDOW_MS, { message: "must be at least 24h, the redelivery window" })
          .prefault("7d"),
        /** How long a finished item's superseded context versions are kept; its highest version always stays. */
        contextHistory: durationSchema.prefault("30d"),
        /** How long cached GitHub reads owned only by finished work are kept after they were last written. */
        githubMirror: durationSchema.prefault("30d"),
      })
      .strict()
      .prefault({})
      .transform(({ runHistory, artifacts, webhookDeliveries, contextHistory, githubMirror }) => ({ runHistoryMs: runHistory, artifactsMs: artifacts, webhookDeliveriesMs: webhookDeliveries, contextHistoryMs: contextHistory, githubMirrorMs: githubMirror })),
    /** The event log: how long it keeps events, and where else it delivers them. */
    events: z
      .object({
        retention: durationSchema.prefault("30d"),
        /** Consumers outside Conveyor; each receives every event at least once, in order. */
        sinks: z.array(eventSinkSchema).default([]),
        /**
         * How long a task waiting for a webhook event sleeps when none comes, by kind of wait.
         * Used only while the repository's webhooks are healthy; otherwise tasks poll.
         */
        fallback: z
          .object({
            default: durationSchema.prefault("15m"),
            ci: durationSchema.prefault("5m"),
            change: durationSchema.prefault("10m"),
            dependencies: durationSchema.prefault("30m"),
          })
          .strict()
          .prefault({}),
        /** Deprecated, no effect: managed-webhook repositories are not read periodically. */
        reconcileInterval: durationSchema.optional(),
        /** Deprecated, no effect. */
        fullReconcileInterval: durationSchema.optional(),
      })
      .strict()
      .prefault({})
      .transform(({ retention, sinks, fallback }) => ({
        retentionMs: retention,
        sinks,
        fallbackMs: { default: fallback.default, ci: fallback.ci, change: fallback.change, dependencies: fallback.dependencies },
      })),
    /** How long Conveyor's copy of GitHub data is used before it is read again, by kind of data. */
    githubCache: z
      .object({
        issue: durationSchema.prefault("1h"),
        change: durationSchema.prefault("1h"),
        permission: durationSchema.prefault("1h"),
        /** A commit's check runs while one still runs. */
        runningChecks: durationSchema.prefault("15m"),
        /** A commit whose check runs all finished, in a repository with a managed webhook ("unlimited": a re-run arrives by delivery); a polled repository reads it again after the shorter of this and runningChecks, and a listing missing a check the gate waits for, or still showing a rerun check's earlier run, is not finished. */
        finishedChecks: waitTimeoutSchema.prefault("unlimited"),
        other: durationSchema.prefault("1h"),
      })
      .strict()
      .prefault({})
      .transform((lifetimes) => ({ ...lifetimes, finishedChecks: lifetimes.finishedChecks ?? Number.POSITIVE_INFINITY })),
    /** Service logs: stdout/stderr, and <logs>/conveyor.log rotated by size. */
    logging: z
      .object({
        level: z.enum(["debug", "info", "warn", "error"]).default("info"),
        /** stdout/stderr format; the file is always JSON lines. */
        format: z.enum(["text", "json"]).default("text"),
        /** conveyor.log is rotated when it would exceed this size. */
        maxFileMegabytes: z.number().positive().max(1024).default(10),
        /** Rotated files kept (conveyor.log.1 ... .N); older ones are deleted. */
        keepFiles: z.number().int().min(0).max(100).default(5),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .transform(({ reconcileInterval, interruptGrace, ...settings }) => ({
    ...settings,
    reconcileIntervalMs: reconcileInterval,
    interruptGraceMs: interruptGrace,
  }));

const steeringSchema = z
  .object({
    agent: identifierSchema,
    workspace: absolutePathSchema,
    /** Optional autonomous health check for stopped board items. */
    periodic: z
      .object({
        interval: durationSchema,
      })
      .strict()
      .transform(({ interval }) => ({ intervalMs: interval }))
      .optional(),
    /** Autonomous recovery of completed stops by the Operator before the owner is notified. */
    recovery: z
      .object({
        enabled: z.boolean().default(false),
        /** How long temporary Operator failures may delay recovery before the stop is handed to the owner. */
        window: durationSchema.default(30 * 60_000),
        /** Another configured agent the recovery run uses when the Operator is unavailable. */
        fallbackAgent: identifierSchema.optional(),
        /** The configured repository external-cause tracking issues are filed in; the affected item's repository by default. */
        trackingRepository: identifierSchema.optional(),
        /** What the Operator may decide for the owner, within limits Conveyor enforces; everything is off by default. */
        decide: z
          .object({
            /** Answer an open question that has options with one of them and a reason. */
            questions: z.boolean().default(false),
            /** Approve protected-path gates for dependency updates up to this size. */
            dependencyUpdates: z.enum(["none", "patch", "minor"]).default("none"),
            /** A version younger than this waits for the owner. */
            minPackageAge: durationSchema.default(3 * 24 * 60 * 60_000),
          })
          .strict()
          .transform(({ minPackageAge, ...decide }) => ({ ...decide, minPackageAgeMs: minPackageAge }))
          .optional(),
      })
      .strict()
      .transform(({ window, ...recovery }) => ({ ...recovery, windowMs: window }))
      .optional(),
  })
  .strict();

const webSchema = z
  .object({
    listen: z.string().min(3).default("127.0.0.1:7788"),
    publicUrl: z.url().optional(),
    steering: steeringSchema.optional(),
    /** Signs dashboard sessions; when unset, Conveyor generates one and keeps it beside the database. */
    sessionSecret: z.string().min(32, "sessionSecret must be at least 32 characters").optional(),
    /** VAPID keys for browser push notifications; the CONVEYOR_VAPID_* variables are the fallback. */
    push: z
      .object({
        publicKey: z.string().min(1),
        privateKey: z.string().min(1),
        subject: z.string().regex(/^(https:\/\/|mailto:)/, "subject must be an https: or mailto: URL"),
      })
      .strict()
      .optional(),
  })
  .strict()
  .prefault({});

/** A key that was removed: any value is refused, with a message that names the key's path. */
const removedKey = (message: string) =>
  z.unknown().superRefine((_value, context) => context.addIssue({ code: "custom", message })).optional();

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One removed key found in a configuration: where it is and what to do instead. */
export interface RemovedKeyIssue {
  path: string[];
  message: string;
}

/**
 * The removed keys a merged configuration still sets, whatever their value. They are looked for before the schema runs,
 * so the error names the key's whole path and what replaces it, not a generic "unrecognized key".
 */
export function removedKeyIssues(merged: unknown): RemovedKeyIssue[] {
  const repositories = isObject(merged) && isObject(merged.repositories) ? merged.repositories : {};
  return Object.entries(repositories).flatMap(([id, repository]) => {
    if (!isObject(repository) || !isObject(repository.agentEgress) || !("localServices" in repository.agentEgress)) return [];
    const path = ["repositories", id, "agentEgress", "localServices"];
    return [{ path, message: `: ${path.join(".")} was removed: declare the services the repository's runs need as repository \`services\` (each run starts its own, on 127.0.0.1 in its pod) and delete this key (\`conveyor config migrate\` does)` }];
  });
}

/** What one worker is allowed; a worker needs no entry. */
const machineSchema = z
  .object({
    repositories: removedKey("per-machine repository lists were removed: delete it, every connected worker may take a job of a private repository (`conveyor config migrate` does)"),
    /** Also the public repositories, and those whose visibility is not known: their changes can come from anyone. */
    publicRepositories: z.boolean().default(false),
    labels: removedKey("machine labels were removed: delete it (`conveyor config migrate` does)"),
    /** Jobs at once, when fewer than the worker offers. */
    slots: z.number().int().min(1).max(64).optional(),
    /** What one job may ask for. */
    memory: memorySchema.optional(),
    cpus: cpusSchema.optional(),
  })
  .strict()
  .transform(({ repositories: _repositories, labels: _labels, ...machine }) => machine);

/** The endpoint other machines connect to as workers; without it there is none. */
const workersSchema = z
  .object({
    listen: z.string().min(3).default("127.0.0.1:7789"),
    /** The address workers dial, through a reverse proxy that terminates TLS. */
    url: z.string().min(1).transform((value, context) => {
      try {
        const url = new URL(coordinatorUrl(value));
        if (url.pathname === WORKER_PATH && !url.search && !url.hash) return url.href;
        context.addIssue({ code: "custom", message: `the address must end with ${WORKER_PATH}` });
      } catch (error) {
        context.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) });
      }
      return z.NEVER;
    }),
    heartbeat: durationSchema.prefault("15s"),
    /** How long a worker that cannot be reached keeps its jobs. */
    lease: durationSchema.prefault("5m"),
    /** What each worker is allowed, by the name it joined with; a worker without an entry takes every private repository. */
    machines: z.record(z.string().min(1).max(100), machineSchema).default({}),
  })
  .strict()
  .refine(({ heartbeat, lease }) => lease >= heartbeat * 2 * MISSED_HEARTBEATS, { path: ["lease"], message: `must be at least ${2 * MISSED_HEARTBEATS} heartbeats` })
  .transform(({ listen, url, heartbeat, lease, machines }) => ({ listen, url, heartbeatMs: heartbeat, leaseMs: lease, machines }));

/**
 * An item source, code host or CI provider as the core sees it: its `type` picks the plugin, and the
 * plugin's own schema validates and completes the rest when the configuration is loaded (#670).
 */
export const providerEntrySchema = z.object({ type: z.string().trim().min(1) }).catchall(z.unknown());
export type ProviderEntry = z.output<typeof providerEntrySchema>;

/** Hosts a harness process itself may reach when egress is enforced: a setting of the harness plugins' runners. */
export const controlPlaneHostsSchema = z
  .array(z.string())
  .optional()
  .superRefine((hosts, context) => {
    for (const issue of validateHttpsHosts(hosts ?? [])) {
      context.addIssue({ code: "custom", message: issue.message.replace("agentEgress.httpsHosts", "controlPlaneHosts") });
    }
  });

/** The runner type of a JSON process (script stages): a core runner, not an agent harness. */
export const JSON_PROCESS_RUNNER = "json-process";

const processRunnerSchema = z
  .object({
    type: z.literal(JSON_PROCESS_RUNNER),
  })
  .strict();

/**
 * What the core reads from a harness runner once its plugin's schema completed it; a harness
 * plugin's schema produces at least this. Which optional settings apply follows the plugin's
 * profile: `sandbox` and `automaticApprovals` when the run's sandbox comes from the runner,
 * `configDir` when the profile names a config-directory variable.
 */
export type HarnessRunnerConfig = {
  type: string;
  /** The harness's executable. */
  command: string;
  /** Hosts the harness process itself may reach when egress is enforced; absent: the profile's. */
  controlPlaneHosts?: string[] | undefined;
  /** The harness's own configuration directory (its login and sessions). */
  configDir?: string | undefined;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  automaticApprovals?: boolean;
  /** The harness entry's `settings.environment`: it reaches the harness program, never its commands. */
  environment?: EnvironmentSettings;
  /** The harness entry's `settings.mcpServers`: they change or remove the servers of the runs on it. */
  mcpServers?: McpServers;
  /** The harness entry's `settings.writableRoots`, `settings.toolchainPaths` and `settings.httpsHosts`. */
  writableRoots?: string[];
  toolchainPaths?: string[];
  httpsHosts?: string[];
  /** The harness entry's own keys of `settings`: the defaults of its agents' harness settings. */
  settings?: HarnessSettings;
};

export type JsonProcessRunnerConfig = { type: typeof JSON_PROCESS_RUNNER };

/**
 * A configured runner. A harness entry is complete only when the configuration was loaded with the
 * plugins; without them it holds only what was written.
 */
export type RunnerConfig = JsonProcessRunnerConfig | HarnessRunnerConfig;

/** Whether a runner is an agent harness rather than the core's JSON process. */
export function isHarnessRunner(runner: RunnerConfig): runner is HarnessRunnerConfig {
  return runner.type !== JSON_PROCESS_RUNNER;
}

/**
 * A runner as the core sees it: a JSON process, validated here, or an agent harness, whose `type`
 * picks the harness plugin whose schema validates and completes the rest when the configuration is
 * loaded. The type is not trimmed: it must name a runner type exactly.
 */
const runnerSchema = z
  .object({ type: z.string().min(1) })
  .catchall(z.unknown())
  .superRefine((entry, context) => {
    if (entry.type !== JSON_PROCESS_RUNNER) return;
    for (const issue of processRunnerSchema.safeParse(entry).error?.issues ?? []) {
      context.addIssue({ code: "custom", path: issue.path, message: issue.message });
    }
  })
  // Typed as the loader leaves it once the harness plugins completed the entry.
  .transform((entry) => entry as RunnerConfig);

/** An agent's settings for its harness: the runner's harness plugin defines and validates the keys. */
export const harnessSettingsSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
export type HarnessSettings = z.infer<typeof harnessSettingsSchema>;

/**
 * The `settings` of a harness entry or an agent: `environment`, and keys the harness plugin defines
 * (validated when the configuration loads with the plugins).
 */
export const harnessLevelSettingsSchema = z
  .object({ environment: environmentSettingsSchema.optional(), mcpServers: mcpServersSchema.optional(), ...accessSettingsShape })
  .catchall(z.union([z.string(), z.number(), z.boolean()]));
const agentSchema = z
  .object({
    name: identifierSchema.optional(),
    title: identifierSchema.optional(),
    runner: identifierSchema,
    model: z.string().min(1).optional(),
    effort: z.enum(["low", "medium", "high", "xhigh", "max", "ultra"]).optional(),
    instructions: absolutePathSchema,
    workspaceAccess: z.enum(["read-only", "workspace-write", "confined"]).default("workspace-write"),
    /** Live web search; a workspace-write agent's own commands also get the network (installs, registries). */
    network: z.boolean().default(false),
    /** Extra directories a workspace-write agent's commands may write, such as package caches. Missing ones are skipped. */
    writableRoots: z.array(homePathSchema).default([]),
    /** Deprecated name of `settings.environment`, still accepted (with a warning). */
    env: environmentSettingsSchema.optional(),
    /** `false` takes the shell away, for a harness that can run without one (the loader refuses it otherwise). */
    shell: z.boolean().default(true),
    /**
     * The agent's settings: `environment`, added to its repository's, stage's and harness's, and its
     * harness's own keys, validated by the harness plugin when the configuration loads.
     */
    settings: harnessLevelSettingsSchema.optional(),
    /** Deprecated: the harness's keys of `settings`, still accepted (with a warning). */
    harnessSettings: harnessSettingsSchema.optional(),
    /** Deprecated name of `harnessSettings`, still accepted (with a warning) for Codex agents. */
    codexConfig: harnessSettingsSchema.optional(),
    /** Deprecated name of `settings.mcpServers`, still accepted (with a warning). */
    mcpServers: mcpServersSchema.optional(),
    /** The exact grant: canonical camelCase tool task names. Defaults to every grantable tool. */
    tasks: z.array(z.string()).optional(),
    /** Legacy snake_case grant; normalised to `tasks` through the alias table. */
    tools: z.array(z.string()).optional(),
  })
  .strict()
  .superRefine((agent, context) => {
    if (agent.harnessSettings && agent.codexConfig) {
      context.addIssue({ code: "custom", path: ["codexConfig"], message: 'is the deprecated name of harnessSettings: set only "harnessSettings"' });
    }
    const { environment, mcpServers: _mcpServers, writableRoots: _roots, toolchainPaths: _toolchain, httpsHosts: _hosts, ...harnessKeys } = agent.settings ?? {};
    if (agent.env && environment) {
      context.addIssue({ code: "custom", path: ["env"], message: 'is the deprecated name of settings.environment: set only "settings.environment"' });
    }
    const legacy = agent.harnessSettings ? "harnessSettings" : agent.codexConfig ? "codexConfig" : undefined;
    if (legacy && Object.keys(harnessKeys).length > 0) {
      context.addIssue({ code: "custom", path: [legacy], message: 'is the deprecated place of the harness keys in settings: set them only in "settings"' });
    }
    if (agent.mcpServers && agent.settings?.mcpServers) {
      context.addIssue({ code: "custom", path: ["mcpServers"], message: 'is the deprecated name of settings.mcpServers: set only "settings.mcpServers"' });
    }
    for (const [path, servers] of [[["settings", "mcpServers"], agent.settings?.mcpServers], [["mcpServers"], agent.mcpServers]] as const) {
      for (const [name, entry] of Object.entries(servers ?? {})) {
        if (entry !== false && entry.readOnlyTools !== undefined) {
          context.addIssue({ code: "custom", path: [...path, name], message: "sets readOnlyTools: read-only lists are defined above agent level" });
        }
      }
    }
    if (agent.tasks && agent.tools) {
      context.addIssue({ code: "custom", path: ["tools"], message: 'use either "tasks" or the legacy "tools", not both' });
      return;
    }
    const key = agent.tasks ? "tasks" : "tools";
    const granted = new Set<string>();
    (agent.tasks ?? agent.tools ?? []).forEach((entry, index) => {
      const name = agent.tasks ? entry : canonicalToolName(entry);
      const fail = (message: string) => context.addIssue({ code: "custom", path: [key, index], message });
      if (entry === "source.set_labels") {
        fail("source.set_labels is no longer available: workflow labels are engine-owned, so remove it from the grant");
      } else if (AGENT_DENIED_TOOLS.includes(name)) {
        fail(`${name} can never be granted to an agent`);
      } else if (!agentGrantableTools().includes(name)) {
        fail(`unknown task "${entry}"`);
      } else if (granted.has(name) && agent.tasks) {
        fail(`task "${name}" is granted more than once`);
      }
      granted.add(name);
    });
  })
  .transform(({ tasks, tools, harnessSettings, codexConfig, env, settings, mcpServers: legacyMcpServers, ...agent }) => {
    const { environment, mcpServers, writableRoots: settingsRoots, toolchainPaths, httpsHosts, ...harnessKeys } = settings ?? {};
    return {
      ...agent,
      // The deprecated `writableRoots` and `settings.writableRoots` are one list: the agent level.
      writableRoots: [...agent.writableRoots, ...(settingsRoots ?? [])],
      toolchainPaths: toolchainPaths ?? [],
      httpsHosts: httpsHosts ?? [],
      mcpServers: mcpServers ?? legacyMcpServers ?? {},
      environment: environment ?? env ?? {},
      harnessSettings: harnessSettings ?? codexConfig ?? harnessKeys,
      tasks: tasks ?? (tools ? [...new Set(tools.map(canonicalToolName))] : agentGrantableTools()),
    };
  });


/** The argv prefix a script path is appended to (default `bun run`); `[]` executes the script itself. */
const interpreterSchema = z.array(z.string().min(1)).optional();

const checkSchema = z
  .object({
    script: absolutePathSchema.optional(),
    interpreter: interpreterSchema,
    verifier: identifierSchema,
  })
  .strict();

const agentRunSchema = z
  .object({ agent: identifierSchema })
  .strict()
  .transform(({ agent }) => ({ type: "agent" as const, agent }));

const scriptRunSchema = z
  .object({
    runner: identifierSchema,
    script: absolutePathSchema,
    interpreter: interpreterSchema,
  })
  .strict()
  .transform(({ runner, script, interpreter }): { type: "script"; runner: string; script: string; interpreter?: string[] } =>
    interpreter ? { type: "script", runner, script, interpreter } : { type: "script", runner, script });

const sourceActionRunSchema = z
  .object({
    sourceAction: identifierSchema,
    with: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .transform(({ sourceAction, with: input }) => ({
    type: "source-action" as const,
    action: sourceAction,
    ...(input ? { input } : {}),
  }));

const stageRunSchema = z.union([
  agentRunSchema,
  scriptRunSchema,
  sourceActionRunSchema,
]);

const lifecycleActionSchema = z
  .object({
    sourceAction: identifierSchema,
    with: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const failurePolicySchema = z
  .object({
    action: z.literal("returnToPrevious"),
    /** Earlier stage to return to; defaults to the immediately preceding stage. */
    stage: identifierSchema.optional(),
  })
  .strict();

const stageSchema = z
  .object({
    id: identifierSchema,
    name: identifierSchema.optional(),
    /** A short sentence the dashboard shows in the stage's information dialog. */
    description: z.string().trim().min(1).max(280).optional(),
    /** An emoji the dashboard shows beside the stage's name. */
    icon: z.string().trim().min(1).max(16).optional(),
    run: stageRunSchema,
    concurrency: z.number().int().positive(),
    enterCheck: identifierSchema.optional(),
    exitCheck: identifierSchema.optional(),
    feedbackCycles: z.number().int().nonnegative().optional(),
    childrenStartAt: identifierSchema.optional(),
    successStatuses: z.array(identifierSchema).min(1).optional(),
    failureStatuses: z.array(identifierSchema).min(1).optional(),
    failureState: identifierSchema.optional(),
    failurePolicies: z.record(identifierSchema, failurePolicySchema).default({}),
    afterSuccess: z.array(lifecycleActionSchema).default([]),
  })
  .strict();

const waitSchema = z
  .object({
    timeout: waitTimeoutSchema.optional(),
    poll: durationSchema.optional(),
  })
  .strict()
  .transform(({ timeout, poll }) => ({
    ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
    ...(poll !== undefined ? { pollMs: poll } : {}),
  }));

const onFailSchema = z
  .union([
    z.literal("retry"),
    z.object({ return: identifierSchema }).strict(),
    z.object({ stop: identifierSchema }).strict(),
  ])
  .transform((value): Route => (value === "retry" ? { retry: true } : value));

const taskOverrideSchema = z
  .object({
    with: z.record(z.string(), z.unknown()).optional(),
    wait: waitSchema.optional(),
    onFail: onFailSchema.optional(),
  })
  .strict();

export const taskEntrySchema = z
  .object({
    id: identifierSchema.optional(),
    task: identifierSchema,
    /** A native exit gate that requires an operator approval after its automatic check passes. */
    manual: z.boolean().optional(),
    when: z.enum(["ci.enabled", "ci.required", "ci.advisory"]).optional(),
  })
  .extend(taskOverrideSchema.shape)
  .strict();

/** The task name a function gate entry is compiled under: it names no registered task, the entry's `gate` names the function. */
export const FUNCTION_GATE_TASK = "gate.function";

/** `<file>#<function>`: a gate file in `<home>/scripts/` and the function it exports. */
export const GATE_REFERENCE = /^([^#]+)#([^#]+)$/;

export const functionGateEntrySchema = z
  .object({
    id: identifierSchema,
    gate: z.string().trim().regex(GATE_REFERENCE, "must be <file>#<function>, for example todos.js#finished"),
    with: taskOverrideSchema.shape.with,
    onFail: onFailSchema.optional(),
  })
  .strict();

type TaskEntryData = z.output<typeof taskEntrySchema>;
type ListEntryData = TaskEntryData & { gate?: string };

/** An entry of a gate list: exactly one of a built-in task (`task`) or a JavaScript function (`gate`). */
function listEntrySchema(allow: "task-or-gate" | "gate") {
  return z.unknown().transform((value, context): ListEntryData => {
    const fail = (message: string, path: PropertyKey[] = []) => {
      context.addIssue({ code: "custom", message, path });
      return z.NEVER;
    };
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fail("entry must be an object");
    const hasTask = "task" in value;
    const hasGate = "gate" in value;
    if (hasTask && hasGate) return fail('an entry names either "task" or "gate", not both');
    if (!hasTask && !hasGate) return fail(allow === "gate" ? 'an entry must name a "gate"' : 'an entry must name a "task" or a "gate"');
    if (hasTask && allow === "gate") return fail('an enter-gate entry names a "gate" (a function), not a "task"');
    const parsed = hasGate ? functionGateEntrySchema.safeParse(value) : taskEntrySchema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) context.addIssue({ code: "custom", message: issue.message, path: issue.path });
      return z.NEVER;
    }
    return hasGate ? { ...parsed.data, task: FUNCTION_GATE_TASK } : (parsed.data as TaskEntryData);
  });
}

/** A native (task-chain) stage: `actions` and `exit-gate`. */
export const nativeStageSchema = z
  .object({
    id: identifierSchema,
    name: identifierSchema.optional(),
    /** A short sentence the dashboard shows in the stage's information dialog. */
    description: z.string().trim().min(1).max(280).optional(),
    /** An emoji the dashboard shows beside the stage's name. */
    icon: z.string().trim().min(1).max(16).optional(),
    approval: z.literal("manual").optional(),
    concurrency: z.number().int().positive(),
    retries: z.number().int().nonnegative().default(2),
    /** Settings for the stage's runs: `environment`, added to the repository's. */
    settings: stageSettingsSchema,
    childrenStartAt: identifierSchema.optional(),
    /** Function gates that run once each time the item enters the stage, before its first action. */
    "enter-gate": z.array(listEntrySchema("gate")).optional(),
    actions: z.array(taskEntrySchema),
    "exit-gate": z.array(listEntrySchema("task-or-gate")).min(1),
  })
  .strict()
  .superRefine((stage, context) => {
    // A function entry always has an id; it must not repeat the id of another entry of the stage.
    const seen = new Map<string, string>();
    const lists: Array<[string, Array<{ id?: string | undefined; task: string; gate?: string | undefined }>]> = [
      ["enter-gate", stage["enter-gate"] ?? []], ["actions", stage.actions], ["exit-gate", stage["exit-gate"]],
    ];
    for (const [list, entries] of lists) {
      for (const [index, entry] of entries.entries()) {
        const id = entry.id ?? entry.task;
        if (seen.has(id) && (entry.gate !== undefined || seen.get(id) === FUNCTION_GATE_TASK)) {
          context.addIssue({ code: "custom", path: [list, index], message: `duplicate instance id "${id}" in stage` });
        }
        if (!seen.has(id)) seen.set(id, entry.gate === undefined ? entry.task : FUNCTION_GATE_TASK);
      }
    }
  })
  .transform(({ "exit-gate": exitGate, "enter-gate": enterGate, ...stage }) => ({
    ...stage,
    ...(enterGate && enterGate.length > 0 ? { enterGate } : {}),
    exitGate,
  }));

/** Accepts a native (task-chain) or legacy (`run`) stage; mixing the two is an error. */
const anyStageSchema = z.unknown().transform((value, context) => {
  const fail = (message: string) => {
    context.addIssue({ code: "custom", message });
    return z.NEVER;
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail("stage must be an object");
  }
  const native = "actions" in value || "exit-gate" in value;
  const legacy = "run" in value;
  if (native && legacy) return fail('a stage is either native (actions/exit-gate) or legacy (run), not both');
  const parsed = (native ? nativeStageSchema : stageSchema).safeParse(value);
  if (!parsed.success) {
    for (const issue of fieldIssues(parsed.error.issues)) {
      context.addIssue({ code: "custom", message: issue.message, path: issue.path });
    }
    return z.NEVER;
  }
  return parsed.data;
});

const pipelineSchema = z
  .object({
    successStatuses: z.array(identifierSchema).min(1).optional(),
    failureStatuses: z.array(identifierSchema).min(1).optional(),
    stages: z.array(anyStageSchema).min(1),
  })
  .strict()
  .superRefine((pipeline, context) => {
    if (pipeline.stages.some((stage) => "run" in stage)) {
      for (const key of ["successStatuses", "failureStatuses"] as const) {
        if (!pipeline[key]) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: `${key} is required when the pipeline has legacy (run) stages`,
          });
        }
      }
    }
    const seen = new Set<string>();
    for (const [index, stage] of pipeline.stages.entries()) {
      if (seen.has(stage.id)) {
        context.addIssue({
          code: "custom",
          path: ["stages", index, "id"],
          message: `duplicate stage id "${stage.id}"`,
        });
      }
      seen.add(stage.id);
    }
  });

const ciModeSchema = z.enum(["required", "advisory", "disabled"]);

/** One strict artifact locator, shared by ci.junit and ci.quality. */
const ciReportLocatorSchema = z.object({
  artifact: z.string().trim().min(1, "must name an artifact").max(256),
  path: z.string().trim().min(1, "must name a report path").max(512).refine(
    (value) => !value.startsWith("/") && !value.split("/").includes(".."),
    "must be a relative path pattern without '..'",
  ),
}).strict();

/**
 * What Conveyor does about flaky tests: `maxReruns` caps the automatic reruns of one failed check per change head (diagnostic
 * reruns count; 0 issues none) and `fileIssues` says whether a named flaky test gets a repair issue.
 */
const ciFlakySchema = z.object({
  maxReruns: z.number().min(0, "maxReruns must not be negative").refine(Number.isInteger, "maxReruns must be a whole number").default(0),
  fileIssues: z.boolean().default(true),
}).strict();
const DEFAULT_CI_FLAKY = { maxReruns: 0, fileIssues: true };
/** The flaky policy a repository's `ci` setting names; `flaky` is always set by loading and optional only for hand-built values. */
export type CiFlakyPolicy = z.output<typeof ciFlakySchema>;
export const ciFlakyPolicy = (ci: { flaky?: CiFlakyPolicy | undefined } | undefined): CiFlakyPolicy => ci?.flaky ?? DEFAULT_CI_FLAKY;

/** A legacy provider name, or an object; normalised to { provider, mode, ignoreChecks, flaky, junit, quality }. */
export const repositoryCiSchema = z
  .union([
    identifierSchema,
    z
      .object({
        provider: identifierSchema.optional(),
        mode: ciModeSchema,
        ignoreChecks: z.array(identifierSchema).default([]),
        flaky: ciFlakySchema.default(DEFAULT_CI_FLAKY),
        junit: ciReportLocatorSchema.optional(),
        quality: ciReportLocatorSchema.optional(),
      })
      .strict(),
  ])
  .optional()
  .transform((value): { provider: string | null; mode: z.infer<typeof ciModeSchema>; ignoreChecks: string[]; flaky?: CiFlakyPolicy; junit?: z.output<typeof ciReportLocatorSchema>; quality?: z.output<typeof ciReportLocatorSchema> } => {
    if (value === undefined) {
      return { provider: null as string | null, mode: "required" as z.infer<typeof ciModeSchema>, ignoreChecks: [] as string[], flaky: DEFAULT_CI_FLAKY };
    }
    if (typeof value === "string") {
      return { provider: value as string | null, mode: "required" as z.infer<typeof ciModeSchema>, ignoreChecks: [] as string[], flaky: DEFAULT_CI_FLAKY };
    }
    return { provider: (value.provider ?? null) as string | null, mode: value.mode, ignoreChecks: value.ignoreChecks, flaky: value.flaky, ...(value.junit === undefined ? {} : { junit: value.junit }), ...(value.quality === undefined ? {} : { quality: value.quality }) };
  });

/** What refinement may write on the issue page and what it must fill before leaving the stage. */
const refinementOutputsSchema = z
  .object({
    /** Organization issue fields refinement may write (for example Effort, Priority). */
    fields: z.array(identifierSchema).default([]),
    require: z
      .object({
        type: z.boolean().default(false),
        /** Organization issue fields that must have a value (a subset of `fields`). */
        fields: z.array(identifierSchema).default([]),
        section: z.boolean().default(false),
      })
      .strict()
      .default({ type: false, fields: [], section: false }),
  })
  .strict()
  .superRefine((outputs, context) => {
    const allowed = new Set(outputs.fields.map((name) => name.toLocaleLowerCase()));
    for (const name of outputs.require.fields) {
      if (!allowed.has(name.toLocaleLowerCase())) {
        context.addIssue({ code: "custom", path: ["require", "fields"], message: `required field ${name} must also be listed in fields` });
      }
    }
  });

const repositorySchema = z
  .object({
    source: identifierSchema,
    codeHost: identifierSchema.optional(),
    address: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "must use owner/repository format"),
    folder: absolutePathSchema,
    baseBranch: identifierSchema.default("main"),
    /** Absent when the repository follows the installation-wide `stages:` list. */
    pipeline: identifierSchema.optional(),
    ci: repositoryCiSchema,
    overrides: z
      .object({
        stages: z
          .record(
            identifierSchema,
            z
              .object({
                /** `true` passes the stage through without running it; it stays in the stage list. */
                skip: z.literal(true).optional(),
                actions: z.record(identifierSchema, taskOverrideSchema).optional(),
                "enter-gate": z.record(identifierSchema, taskOverrideSchema).optional(),
                "exit-gate": z.record(identifierSchema, taskOverrideSchema).optional(),
              })
              .strict()
              .transform(({ "exit-gate": exitGate, "enter-gate": enterGate, ...stage }) => ({
                ...stage,
                ...(enterGate ? { enterGate } : {}),
                ...(exitGate ? { exitGate } : {}),
              })),
          )
          .default({}),
      })
      .strict()
      .optional(),
    /** The services the repository's steps may list in `settings.services`; each run starts its own. */
    services: servicesSchema.optional(),
    /** What the repository's working environment needs; checked before items use it. */
    requires: requirementsSchema.optional(),
    agentEgress: agentEgressSchema.optional(),
    agentToolchainPaths: agentToolchainPathsSchema.optional(),
    /** Settings for the repository's runs: `environment`, added to the root's. */
    settings: repositorySettingsSchema,
    concurrency: z.number().int().positive().default(1),
    inFlight: z
      .object({
        limit: z.number().int().positive(),
        from: identifierSchema,
      })
      .strict()
      .optional(),
    extraTrustedLogins: z.array(
      z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?:\[bot\])?$/i, "must be a GitHub login"),
    ).default([]),
    systemLabels: z.array(identifierSchema).default([]),
    refinement: refinementOutputsSchema.optional(),
  })
  .strict();

const labelsSchema = z
  .object({
    enrollment: identifierSchema.default("conveyor"),
    stageTemplate: z.string().includes("{stage}"),
    states: z.record(identifierSchema, identifierSchema),
    metadata: z
      .object({
        closable: identifierSchema,
        orderTemplate: z.string().includes("{number}"),
        noSplit: identifierSchema.optional(),
        paused: identifierSchema.optional(),
      })
      .strict(),
    /** A stage's approval label when the default `<enrollment>:<stage>:approval-required` cannot be used. */
    approvalAliases: z.record(identifierSchema, identifierSchema).default({}),
  })
  .strict()
  .transform((labels) => ({
    ...labels,
    metadata: {
      ...labels.metadata,
      noSplit: labels.metadata.noSplit ?? `${labels.enrollment}:no-split`,
      paused: labels.metadata.paused ?? `${labels.enrollment}:paused`,
    },
  }));

/** How Conveyor treats GitHub being unavailable. */
const githubSchema = z
  .object({
    /** How long an item waits out a GitHub outage before it needs intervention. */
    outageWaitLimit: durationSchema.prefault("2h"),
  })
  .strict()
  .prefault({});

const baseConfigSchema = z
  .object({
    settings: settingsSchema,
    github: githubSchema,
    web: webSchema,
    workers: workersSchema.optional(),
    sources: z.record(identifierSchema, providerEntrySchema).default({}),
    ci: z.record(identifierSchema, providerEntrySchema).default({}),
    codeHosts: z.record(identifierSchema, providerEntrySchema).default({}),
    runners: z.record(identifierSchema, runnerSchema).default({}),
    agents: z.record(identifierSchema, agentSchema).default({}),
    checks: z.record(identifierSchema, checkSchema).default({}),
    labels: labelsSchema,
    /** The installation-wide stage list that repositories without `pipeline:` follow. */
    stages: z.array(anyStageSchema).min(1).optional(),
    pipelines: z.record(identifierSchema, pipelineSchema).default({}),
    repositories: z.record(identifierSchema, repositorySchema).default({}),
  })
  .strict()
  .superRefine((config, context) => {
    if (config.stages === undefined) return;
    if (Object.keys(config.pipelines).length > 0) {
      context.addIssue({
        code: "custom",
        path: ["stages"],
        message: "stages and pipelines are both defined: use only one (stages is the installation-wide stage list; pipelines is deprecated)",
      });
    }
    const seen = new Set<string>();
    for (const [index, stage] of config.stages.entries()) {
      if (!isNativeStage(stage)) {
        context.addIssue({ code: "custom", path: ["stages", index, "run"], message: "legacy (run) stages are not allowed in stages; use actions and exit-gate" });
      }
      if (seen.has(stage.id)) {
        context.addIssue({ code: "custom", path: ["stages", index, "id"], message: `duplicate stage id "${stage.id}"` });
      }
      seen.add(stage.id);
    }
  });

type ParsedConfig = z.output<typeof baseConfigSchema>;
type ParsedRepository = ParsedConfig["repositories"][string];

/** The pipeline name a top-level `stages:` list is compiled under. */
export const STAGES_PIPELINE = "stages";

/** The longest label name GitHub accepts. */
const LABEL_LIMIT = 50;

/**
 * The approval label of every configured stage: its alias, else `<enrollment>:<stage>:approval-required`.
 * A label that clashes with another control label, leaves the enrollment namespace or exceeds GitHub's
 * limit fails the load; null after reporting the issues.
 */
function resolveApprovalLabels(
  labels: ParsedConfig["labels"],
  stageIds: readonly string[],
  context: z.core.$RefinementCtx,
): Record<string, string> | null {
  const stages = [...new Set(stageIds)];
  const workflow = new Set([
    labels.enrollment, labels.metadata.closable, labels.metadata.noSplit, labels.metadata.paused, ...Object.values(labels.states),
    ...stages.map((stage) => labels.stageTemplate.replace("{stage}", stage)),
  ]);
  const issues: string[] = [];
  const fail = (path: (string | number)[], message: string) => {
    issues.push(message);
    context.addIssue({ code: "custom", path, message });
  };
  const approvals: Record<string, string> = {};
  const owner = new Map<string, string>();
  for (const stage of stages) {
    const alias = labels.approvalAliases[stage];
    const label = alias ?? `${labels.enrollment}:${stage}:approval-required`;
    approvals[stage] = label;
    const where = alias === undefined ? ["labels", "approvalAliases"] : ["labels", "approvalAliases", stage];
    if (alias !== undefined) {
      if (!alias.startsWith(`${labels.enrollment}:`)) fail(where, `labels.approvalAliases.${stage}: the alias "${alias}" must start with "${labels.enrollment}:"`);
      else if (alias.length > LABEL_LIMIT) fail(where, `labels.approvalAliases.${stage}: the alias "${alias}" is longer than ${LABEL_LIMIT} characters (GitHub's label limit)`);
    } else if (label.length > LABEL_LIMIT) {
      fail(where, `stage "${stage}": its approval label "${label}" is longer than ${LABEL_LIMIT} characters (GitHub's label limit); set a shorter one in labels.approvalAliases`);
    }
    if (workflow.has(label)) {
      fail(where, alias === undefined
        ? `stage "${stage}": its approval label "${label}" is already another label Conveyor uses; set a different one in labels.approvalAliases`
        : `labels.approvalAliases.${stage}: the alias "${alias}" is already a label Conveyor uses`);
    }
    const other = owner.get(label);
    if (other !== undefined) {
      fail(where, alias === undefined && labels.approvalAliases[other] === undefined
        ? `stage "${stage}": its approval label "${label}" is also the approval label of stage "${other}"`
        : `labels.approvalAliases: the label "${label}" is the approval label of both "${other}" and "${stage}"`);
    }
    owner.set(label, stage);
  }
  return issues.length === 0 ? approvals : null;
}

/**
 * A repository without `pipeline:` follows the top-level `stages:` list, which is carried as the
 * pipeline named `stages` so every consumer reads one shape.
 */
export const configSchema = baseConfigSchema.transform((config, context) => {
  const repositories: Record<string, Omit<ParsedRepository, "pipeline"> & { pipeline: string }> = {};
  for (const [id, repository] of Object.entries(config.repositories)) {
    const pipeline = repository.pipeline ?? (config.stages ? STAGES_PIPELINE : undefined);
    if (pipeline === undefined) {
      context.addIssue({ code: "custom", path: ["repositories", id, "pipeline"], message: "is required when no top-level stages list is defined" });
      return z.NEVER;
    }
    for (const [index, name] of (repository.requires?.services ?? []).entries()) {
      if (!Object.hasOwn(repository.services ?? {}, name)) {
        context.addIssue({ code: "custom", path: ["repositories", id, "requires", "services", index], message: `repository ${id} requires the service ${name}, which it does not declare in services` });
        return z.NEVER;
      }
    }
    repositories[id] = { ...repository, pipeline };
  }
  const pipelines = config.stages ? { ...config.pipelines, [STAGES_PIPELINE]: { stages: config.stages } } : config.pipelines;
  const stageIds = Object.values(pipelines).flatMap((pipeline) => pipeline.stages.map((stage) => stage.id));
  const approvals = resolveApprovalLabels(config.labels, stageIds, context);
  if (approvals === null) return z.NEVER;
  return { ...config, labels: { ...config.labels, approvals }, pipelines, repositories };
});

export type ConveyorConfigData = z.output<typeof configSchema>;
export type PipelineStageConfig = ConveyorConfigData["pipelines"][string]["stages"][number];
export type NativeStageConfig = z.output<typeof nativeStageSchema>;
export type StageConfig = z.output<typeof stageSchema>;
export type StageRunConfig = StageConfig["run"];
export type TaskEntryConfig = ListEntryData;
export type TaskOverrideConfig = z.output<typeof taskOverrideSchema>;

export function isNativeStage(stage: PipelineStageConfig): stage is NativeStageConfig {
  return "actions" in stage;
}
