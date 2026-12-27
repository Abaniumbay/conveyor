// The `script` task group. `script.run` runs an operator script under the recovery protocol
// documented in docs/tasks.md; `script.succeeded` checks the captured result. A script that ran
// to completion always lets `script.run` pass, even when it reported failure: whether that is
// acceptable is the exit gate's decision (`script.succeeded`), not the action's.

import { z } from "zod";

import { localBackend } from "../execution/local";
import { ExecutionLostError, NoWorkerError, type PreparedExecution } from "../execution/types";
import { collectProcess, resolveProcessInput, RunnerProcessError } from "../runner/json-process";
import { memoryLimitText, memoryStopReason } from "../execution/memory-kill";
import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";
import { accessSettingsShape } from "../config/access-settings";
import { serviceListSchema } from "../config/service-settings";
import { imageSettingsSchema } from "../config/image-settings";
import { removedPlacementSchema } from "../config/removed-placement";
import { resourcesSchema } from "../config/resources";
import { scriptRunVariables } from "../config/run-environment";
import { environmentSettingsSchema } from "../isolation/run-environment";
import { scriptCommand } from "../self";
import { CONTAINER_WORKSPACE } from "../isolation/container-launch";
import { log } from "../log/logger";
import { keepStepOutput } from "./script-log";
import { StaleEpochError } from "../db/journal";
import { createHash } from "node:crypto";
import type { ScriptConfinement } from "../isolation/script-launch";
import { confinedScriptJob } from "./script-sandbox";
import { recordStep } from "./step-record";
import { workingState } from "../workspace/state";
import { reuseInputs, REUSE_UNCHANGED_INPUTS } from "./script-reuse";
import { compareExecutions, failuresFromLog, testKeyOf } from "../app/flaky";
import { displayFlakyTest, flakyTestKey, type FlakyTest } from "../db/flaky";
import { transferGit } from "../workspace/transfer";
import { ciFlakyPolicy } from "../config/schema";
import type { ScriptContext, ScriptRecoveryObservation, ScriptRecoveryRequest } from "./context";
import { defineGroup, fail, InfrastructureError, pass, TransientScriptError, type TaskArgs, type TaskResult, type TaskDefinition, ScriptFailedError } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import { environmentWait } from "./environment-wait";
import { waitForWorker } from "./worker-wait";
import { resolveStepServices } from "../config/services";

/** What the script group uses: the stored item and workspace, the repository folder and the interrupt signal. */
export interface ScriptTaskDeps extends Pick<TaskDeps, "config" | "repository" | "issueId" | "signal" | "execution" | "flakyIssues" | "flakyTests" | "notify" | "environment"> {
  store: Pick<TaskStore, "getIssue" | "getActiveWorkspace" | "stepExecutions" | "environmentChecks">;
}

type Deps = ScriptTaskDeps;
type ScriptResult = ScriptContext["results"][string];
type Recovery = ScriptResult["recovery"];

const OUTPUT_TAIL_BYTES = 4096;
/** EX_TEMPFAIL: a script exits with it to say "temporary failure, try again later". */
const EX_TEMPFAIL = 75;
/** What `docker run` and `podman run` exit with when the container could not be created or its command invoked. */
const ENGINE_FAILURES = [125, 126, 127];

/**
 * A Podman container's command runs through `/bin/sh` (the memory-kill capture), which an image without a shell cannot start: the engine
 * says so itself (exit 125 to 127), or its init process does (exit 1, "failed to exec pid1").
 */
function throwIfShellMissing(container: { engine: string } | undefined, error: unknown, subject: string, image: string | undefined): void {
  if (container?.engine !== "podman" || !(error instanceof RunnerProcessError) || error.stdout.trim() !== "") return;
  const engineSaid = error.exitCode !== null && ENGINE_FAILURES.includes(error.exitCode) && /\/bin\/sh/.test(error.stderr) && /not found|no such file/i.test(error.stderr);
  if (!engineSaid && !/failed to exec pid1: No such file or directory/i.test(error.stderr)) return;
  throw new InfrastructureError(`${subject} could not start: the image${image ? ` ${image}` : ""} has no shell (/bin/sh), which the memory-kill capture of a container step needs: use an image that has /bin/sh`, { cause: error });
}

/** The request as a containerized script sees it: the working folder is `/workspace`, as that is the only place it exists there. */
function inContainer(input: Record<string, unknown>, hasWorkspace: boolean): Record<string, unknown> {
  const repository = (value: unknown) => (value && typeof value === "object" ? { ...value, folder: CONTAINER_WORKSPACE } : value);
  return {
    ...input,
    ...(hasWorkspace ? { workspace: CONTAINER_WORKSPACE } : { repository: repository(input.repository) }),
    ...(input.context && typeof input.context === "object"
      ? { context: { ...input.context, ...(hasWorkspace ? {} : { repository: repository((input.context as { repository?: unknown }).repository) }) } }
      : {}),
  };
}

const runConfig = z
  .object({
    script: z.string().min(1, "script must be a path"),
    recovery: z.enum(["replay-safe", "reconcile"], {
      error: 'recovery is required and must be "replay-safe" or "reconcile"',
    }),
    /** The argv prefix the script path is appended to; default `bun run`. `[]` executes the script itself. */
    interpreter: z.array(z.string().min(1)).optional(),
    /** The step's settings: `environment` and the access lists, added to the root's, the repository's and the stage's. */
    settings: z.object({ environment: environmentSettingsSchema.default({}), image: imageSettingsSchema.optional(), placement: removedPlacementSchema.optional(), resources: resourcesSchema.optional(), services: serviceListSchema.optional(), ...accessSettingsShape }).strict().optional(),
    /** Auxiliary files the sandboxed script may read, absolute once loaded (relative ones resolve like `script`). */
    readableFiles: z.array(z.string().min(1)).optional(),
    /** `false` runs the step directly on the service host. Omitted: the script is confined (default). */
    sandbox: z.boolean().optional(),
    /** `unchanged-inputs`: the step's last successful result stands while the code and the step's configuration are unchanged. Omitted: the step runs every time. */
    reuse: z.literal(REUSE_UNCHANGED_INPUTS, { error: `reuse must be "${REUSE_UNCHANGED_INPUTS}"` }).optional(),
  })
  .strict();
type RunConfig = z.output<typeof runConfig>;

const succeededConfig = z.object({ run: z.string().min(1, "run must name a script.run instance") }).strict();

/** Today's producer-result JSON, optionally extended with an operation id and an artifact URL. */
const applyOutput = z
  .object({
    outcome: z.enum(["success", "failure"]),
    summary: z.string().trim().min(1),
    reason: z.string().nullable().optional(),
    externalOperationId: z.string().min(1).nullable().optional(),
    artifactUrl: z.string().min(1).nullable().optional(),
  })
  .passthrough();
type ApplyOutput = z.output<typeof applyOutput>;

const observeOutput: z.ZodType<ScriptRecoveryObservation> = z.discriminatedUnion("state", [
  z.object({ state: z.literal("already-applied"), operationId: z.string().min(1).nullable(), result: applyOutput }),
  z.object({ state: z.literal("not-applied") }),
  z.object({ state: z.literal("indeterminate"), reason: z.string().min(1) }),
]) as never;

function tail(text: string): string {
  let out = text.trim().slice(-OUTPUT_TAIL_BYTES);
  while (Buffer.byteLength(out) > OUTPUT_TAIL_BYTES) out = out.slice(1);
  return out;
}

/** What a process wrote, as the end of a message about it; nothing when it wrote nothing. */
const written = (text: string): string => text.trim() ? `: ${tail(text)}` : "";

/**
 * The engines themselves exit 125 (the engine failed), 126 (the command cannot be invoked) and 127 (not found) when the container could not
 * start, and write nothing to stdout; a script that exits with one of them after producing output failed on its own.
 */
function engineExit(error: RunnerProcessError, code: number, at: { step: string; script: string; engine: string; couldNot: string }): Error {
  const wrote = written(error.stderr);
  // 125 is the engine's own failure and may pass next time. 126 and 127 mean a command was not found or could not be run,
  // by the script or by the engine starting it: the output says which, and another run would not change it.
  if (code === 125) return new InfrastructureError(`${at.step}: ${at.couldNot} (exit 125)${wrote}`, { cause: error });
  return new ScriptFailedError(`${at.step}: ${at.script} exited ${code} in the ${at.engine} container: a command was not found or could not be run, or the container could not start${wrote}`, { cause: error });
}

/** What a script step's failed process means: a temporary failure, a fault to try again, or the script's own failure. */
function scriptProcessError(error: unknown, { phase, script, engine }: { phase: string; script: string; engine: string | null }): unknown {
  const step = `script.run ${phase}`;
  const options = { cause: error };
  const couldNot = `the ${engine} container for ${script} could not start`;
  if (error instanceof ExecutionLostError) return new InfrastructureError(`${step}: ${error.message}`, options);
  if (!(error instanceof RunnerProcessError)) {
    // The engine client could not even be spawned.
    return engine ? new InfrastructureError(`${step}: ${couldNot}: ${error instanceof Error ? error.message : String(error)}`, options) : error;
  }
  const code = error.exitCode;
  if (code === EX_TEMPFAIL) return new TransientScriptError(`${step}: ${script} exited ${EX_TEMPFAIL} (temporary failure)${written(error.stderr)}`, options);
  if (engine && code !== null && ENGINE_FAILURES.includes(code) && error.stdout.trim() === "") return engineExit(error, code, { step, script, engine, couldNot });
  // 128 and above is a signal: something outside the script may have ended it, so it is tried again.
  if (code === null || code === 0 || code >= 128) return new InfrastructureError(`${step} failed: ${error.message}`, options);
  // A script that wrote its error to stdout only still shows it.
  const printed = !error.stderr.trim() && error.stdout.trim() ? `\n${tail(error.stdout)}` : "";
  return new ScriptFailedError(`${step} failed: ${error.message}${printed}`, options);
}

/** A result with `transient: true` is a temporary failure, whatever else it contains. */
function throwIfTransient(script: string, stdout: string): void {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch {
    return;
  }
  if (typeof decoded !== "object" || decoded === null || (decoded as { transient?: unknown }).transient !== true) return;
  const { summary, reason } = decoded as { summary?: unknown; reason?: unknown };
  const detail = [reason, summary].find((value): value is string => typeof value === "string" && value.trim() !== "");
  throw new TransientScriptError(`script.run apply: ${script} reported a temporary failure (transient: true)${detail ? `: ${detail.trim()}` : ""}`);
}

function parseOutput<T>(task: string, phase: string, schema: z.ZodType<T>, stdout: string): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch (error) {
    throw new InfrastructureError(`${task} ${phase} output is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "output"}: ${i.message}`).join("; ");
    throw new InfrastructureError(`${task} ${phase} output is invalid: ${issues}`);
  }
  return parsed.data;
}

/** The process a failed step ran, whose output the failure carries. */
function processOf(error: unknown): RunnerProcessError | null {
  const cause = error instanceof InfrastructureError ? error.cause : error;
  return cause instanceof RunnerProcessError ? cause : null;
}

/** Keeps the complete output of a step for the recovery of its stop. */
const keepOutput = (deps: { config?: { settings?: { artifacts?: string } } }, itemId: unknown, executionId: string | null, output: { stdout: string; stderr: string } | null) =>
  keepStepOutput(deps.config?.settings?.artifacts, String(itemId), executionId, output);

/** The nonzero exit of a script's process that a failed step carries as the cause of its error. */
function failedExit(error: unknown): RunnerProcessError | null {
  const cause = error instanceof Error ? error.cause : null;
  return cause instanceof RunnerProcessError && cause.exitCode !== null && cause.exitCode !== 0 && cause.message.startsWith("process exited with code") ? cause : null;
}

/** Reads a script's output; after a memory kill, output that cannot be read gives null instead of an error. */
function afterKill<T>(killed: unknown, read: () => T): T | null {
  if (!killed) return read();
  try {
    return read();
  } catch {
    return null;
  }
}

const toResult = (recovery: Recovery, output: ApplyOutput, operationId: string | null, outputTail: string): ScriptResult => ({
  passed: output.outcome === "success",
  recovery,
  externalOperationId: operationId ?? output.externalOperationId ?? null,
  summary: output.summary,
  reason: output.reason?.trim() || null,
  artifactUrl: output.artifactUrl ?? null,
  outputTail,
  finishedAt: new Date().toISOString(),
});

/**
 * What a step that opted in compares with its last success: the digest of its inputs (on a worker with the limits it would
 * run under) and the image its worker's engine selects, asked before the run. `image` is absent only for an attempt that is already
 * interrupted. After the run the same worker is asked again, and a success is kept only when the two answers agree.
 */
interface ReuseState {
  inputs: string;
  fingerprint: string;
  job: ScriptConfinement | null;
  image?: { worker: string; image: string | null; limits: unknown } | undefined;
}

const mixed = (inputs: string, limits: unknown) => createHash("sha256").update(`${inputs}\0${JSON.stringify(limits ?? null)}`).digest("hex");

/** The result the step may reuse: its last success, when it ran on the same inputs (and, on a worker, from the image that worker selects now). */
function reusableResult(deps: Deps, step: { itemId: string; stageId: string; stepId: string; attemptKey: string; expectedEpoch?: number | undefined }, state: ReuseState): unknown {
  try {
    const executions = deps.store.stepExecutions();
    const earlier = executions.keptResult(step);
    if (!earlier || earlier.fingerprint !== state.fingerprint) return null;
    if (state.job?.confinement === "container") {
      const now = state.image;
      if (!now || now.image === null || earlier.worker?.id !== now.worker || earlier.worker.imageId !== now.image) return null;
    }
    executions.reuse(step, earlier.executionId);
    return earlier.result;
  } catch (error) {
    // A stage that was fenced meanwhile is not an attempt that may record anything.
    if (error instanceof StaleEpochError) throw error;
    log.warn("The earlier result of a script step could not be checked; it runs again", { item: step.itemId, stage: step.stageId }, error);
    return null;
  }
}

interface ScriptFlaky {
  deps: Deps;
  check: string;
  folder: string;
  issueId: string;
  stageId: string;
  config: RunConfig;
  /** The stage epoch the step runs in: a stage that moved on while the process ran publishes nothing. */
  expectedEpoch?: number | undefined;
  /** The digest of what a launch would run on now (inputs and resolved launch), or null when that cannot be established. */
  fingerprint: () => Promise<string | null>;
}

const fingerprintOf = (input: ScriptFlaky) => input.fingerprint();

async function headOf(folder: string): Promise<string> {
  try {
    return await (await transferGit(resolveFilesystemPath(folder)))(["rev-parse", "--verify", "HEAD^{commit}"]);
  } catch {
    return "unknown";
  }
}

/**
 * Records one launch of a replay-safe script as an execution of its check, comparable with the others that ran on the same code
 * inputs, and records what the executions show: the tests that failed in one and not in another (or, when the failure names no test,
 * the check itself). A launch is comparable only when the inputs it started with are those it ended with. A failure of a test
 * already known to be flaky is one more failing execution of it. Returns what the failure names: `named` is false when it names
 * no test unambiguously (nothing is repeated for it); `allKnown` when every named test is already known flaky.
 */
async function observeScriptExecution(input: ScriptFlaky, result: ScriptResult, key: string, before: string | null, stage: string): Promise<{ named: boolean; allKnown: boolean }> {
  const { deps, check } = input;
  const repositoryId = deps.repository.id;
  const store = deps.flakyTests!;
  const fence = () => deps.store.stepExecutions().fence(input.issueId, input.expectedEpoch);
  const failures = result.passed ? null : failuresFromLog([result.reason, result.summary].filter(Boolean).join("\n"));
  const outcome = { named: failures !== null, allKnown: failures === null || failures.every((test) => store.isKnown(repositoryId, test)) };
  if (before === null) return outcome;
  // What the launch ran on is what it started on: files it changed while running make its result no evidence about the inputs it began with.
  if (await fingerprintOf(input) !== before) return outcome;
  const at = new Date().toISOString();
  const commit = await headOf(input.folder);
  fence();
  store.recordExecution({ repositoryId, key, group: before, commit, check, outcome: result.passed ? "passed" : "failed", tests: failures, runRef: key, at });
  const keys = new Set<string>();
  for (const test of failures ?? []) {
    if (!store.isKnown(repositoryId, test)) continue;
    keys.add(store.detect({ repositoryId, check, test, commit, at, issueId: input.issueId, evidence: [{ executionKey: key, role: "failing", commit, runRef: key, error: test.error }] }).key);
  }
  const fresh = concludeScriptFlakes(input, { group: before, commit, at }, keys);
  fence();
  await announceScriptFlakes(input, fresh, stage);
  fence();
  if (keys.size > 0 && deps.flakyIssues && ciFlakyPolicy(deps.config.repositories?.[repositoryId]?.ci).fileIssues) {
    try { await deps.flakyIssues.file(repositoryId, [...keys]); }
    catch (error) { log.warn("Filing a flaky-test issue failed; the step goes on", { item: input.issueId, check }, error); }
  }
  return outcome;
}

/** Records the tests that failed in one execution of the group and not in another; returns the new detections and adds the named ones' keys to `keys`. */
function concludeScriptFlakes(input: ScriptFlaky, at: { group: string; commit: string; at: string }, keys: Set<string>): Array<{ test: FlakyTest | null }> {
  const { deps, check } = input;
  const repositoryId = deps.repository.id;
  const store = deps.flakyTests!;
  const fresh: Array<{ test: FlakyTest | null }> = [];
  for (const flake of compareExecutions(store.executions(repositoryId, at.group, check))) {
    const error = flake.test === null ? null : flake.failing.tests?.find((test) => testKeyOf(test) === testKeyOf(flake.test!))?.error ?? null;
    // A check known only by its name is told once; later executions of it add evidence without another message.
    const had = flake.test === null && store.detection(repositoryId, flakyTestKey(check, null)) !== null;
    const found = store.detect({
      repositoryId, check, test: flake.test, commit: at.commit, at: at.at, issueId: input.issueId,
      evidence: [
        { executionKey: flake.failing.key, role: "failing", commit: flake.failing.commit, runRef: flake.failing.runRef, error },
        { executionKey: flake.other.key, role: flake.other.outcome === "passed" ? "passing" : "absent", commit: flake.other.commit, runRef: flake.other.runRef, error: null },
      ],
    });
    if (found.fresh && !had) fresh.push({ test: flake.test });
    if (flake.test !== null) keys.add(found.key);
  }
  return fresh;
}

async function announceScriptFlakes(input: ScriptFlaky, fresh: Array<{ test: FlakyTest | null }>, stage: string): Promise<void> {
  const { deps, check } = input;
  const named = fresh.filter((entry) => entry.test !== null).map((entry) => displayFlakyTest(entry.test!));
  if (named.length > 0) await deps.notify?.(`Flaky ${named.length === 1 ? "test" : "tests"} in ${check}: ${named.sort().join(", ")} failed in one execution and not in another on the same code inputs.`, stage);
  if (fresh.some((entry) => entry.test === null)) await deps.notify?.(`Flaky check ${check}: it failed and passed on the same code inputs; the failing test is not known.`, stage);
}

const run: TaskDefinition<RunConfig, unknown, Deps> = {
  name: "script.run",
  kind: "act",
  description:
    "Runs `<interpreter> <script>` (default `bun run <script>`) in the workspace (or the repository folder) with the script protocol on stdin. `replay-safe` scripts are applied every time; `reconcile` scripts are applied on the first run and, after a restart, observed first and applied only when not yet applied (an indeterminate observation stops for intervention). A script that completes passes this task unless the memory kill described at the end of this text applies; the bounded result is captured per instance in `script`. A sandboxed step goes to a connected worker, which runs it in a rootless Podman container over its own copy of the working folder (the working folder is mounted read-write at `/workspace`, the working directory, the script is mounted read-only, and the container uses the repository's `agentEgress` network policy); it waits while no worker fits and never starts on the coordinator. `settings.image` (`reference`, `pull`: `missing` or `always`, `platform`: `linux/amd64` or `linux/arm64`) names its container image, set at the root, a repository, a native stage or the step, the most specific level winning; a sandboxed step without an effective image is a configuration error. `sandbox: false` runs the script directly on the service host and needs no image. `reuse: unchanged-inputs` opts the step in to reusing its last successful result: a script eligible for reuse depends only on the code inputs and its effective configuration, and the step does not start again while none of them changed. The code inputs are the commit HEAD names, the index, every working file that is tracked or not ignored (content, additions and removals), the merge base with the repository's base branch and the content of the script file; the effective configuration is the recovery mode, interpreter, the step's settings, the resolved image, resources, access lists, services, package cache, network policy and environment, and, for a step on a worker, the image that worker's engine selects. Only a successful result of the same item and step is reused (never a failure, an interrupted or a lost run), and a reuse is recorded in the item's history with the original execution. Reuse is opt-in: without `reuse` the step runs every time. A step on a worker is reused only when the worker it would be placed on selects the image its success ran from (`pull: always` pulls first, as a run would; another policy fetches nothing, and an image that worker does not hold yet is not reused); a worker that cannot say runs it. A `reconcile` step that resumes observes first and never takes a stored result. A `replay-safe` step whose failure names a failed test (a runner line such as `(fail) Suite > test`) is applied again before the failure is returned, once for an unknown test and up to `ci.flaky.maxReruns` for known flaky ones; the tests that failed in one execution and not in another on the same code inputs are recorded as flaky. A `reconcile` step is never applied again by this policy. Inputs that cannot be established (not a Git worktree, an unresolved base branch, an unreadable script, Git fails) run the step again. A failure to prepare the image or start the container is an infrastructure error; the script never runs on the coordinator in a container or Bubblewrap. When the kernel kills a process of the step's container because it ran out of memory and the step then fails (a non-zero exit or a reported failure), the item stops for intervention with a reason that names the step and the memory limit and tells you to raise `settings.resources.memory`; the failure is neither retried nor routed, and the agent is not sent back. A step that succeeds in spite of such a kill passes, with a warning in the item's history.",
  reads: ["repository", "run"],
  writes: ["script"],
  invalidates: [],
  config: runConfig,
  async run({ context, config, deps, instance }: TaskArgs<RunConfig, unknown, Deps>) {
    const issue = deps.store.getIssue(deps.issueId);
    if (!issue) throw new InfrastructureError(`issue ${deps.issueId} is not stored`);
    // A step in a container waits, before anything starts, for a prerequisite of its environment that is confirmed failed.
    if (config.sandbox !== false) {
      await deps.environment?.settled(deps.repository.id, "script");
      const wait = environmentWait(deps.store, { repositoryId: deps.repository.id, issueId: deps.issueId, needs: { environment: "script", services: resolveStepServices(deps.config, { repositoryId: deps.repository.id, stageId: instance.stage }, config) } });
      if (wait) return wait;
    }
    const activeWorkspace = deps.store.getActiveWorkspace(deps.issueId);
    const workspace = activeWorkspace ? resolveFilesystemPath(activeWorkspace.path) : null;
    const repository = { ...deps.repository, folder: resolveFilesystemPath(deps.repository.folder) };
    const step = { itemId: String(issue.id), stageId: instance.stage, stepId: instance.id };
    const variables = scriptRunVariables(deps.config, {
      runId: instance.idempotencyKey, repositoryId: deps.repository.id, itemId: String(issue.id), stageId: instance.stage,
      step: config.settings?.environment,
    });
    const folder = workspace ?? repository.folder;
    const confined = () => confinedScriptJob({
      config: deps.config, repositoryId: deps.repository.id, repositoryFolder: repository.folder, workspace,
      stageId: instance.stage, instanceKey: `${instance.id}\0${instance.idempotencyKey}`,
      script: config.script, interpreter: config.interpreter, readableFiles: config.readableFiles, step: config.settings,
      env: variables, signal: deps.signal,
      item: { id: String(issue.id), stepId: instance.id, branch: activeWorkspace?.branch ?? null, baseBranch: deps.repository.baseBranch },
    });
    const expectedEpoch = context.run?.stageEpoch;
    // A step that opted in compares its inputs with those of its last success before anything starts. What it cannot establish, it runs.
    // Nothing is prepared for an interrupted attempt or a resumed reconcile step (which observes first and takes no stored result);
    // the image its worker selects is asked before the run, so the one the run started from is known.
    const reuseState = async (): Promise<ReuseState | null> => {
      let job: Awaited<ReturnType<typeof confined>> | null = null;
      if (config.sandbox !== false) {
        try {
          job = await confined();
        } catch (error) {
          log.warn("The launch of a script step could not be resolved to compare its inputs; it runs again", { item: step.itemId, stage: step.stageId }, error);
          return null;
        }
      }
      const inputs = await reuseInputs({ deps, stageId: instance.stage, itemId: step.itemId, folder, job, config });
      if (inputs === null) return null;
      if (job === null) return { inputs, fingerprint: inputs, job };
      if (job.confinement !== "container") return null;
      if (deps.signal?.aborted) return { inputs, fingerprint: inputs, job };
      const image = await deps.execution?.imageOf?.(job) ?? null;
      return image ? { inputs, fingerprint: mixed(inputs, image.limits), job, image } : { inputs, fingerprint: inputs, job };
    };
    const reuse = config.reuse === undefined || deps.signal?.aborted || (config.recovery === "reconcile" && instance.resumed) ? null : await reuseState();
    if (reuse && !deps.signal?.aborted) {
      const reused = reusableResult(deps, { ...step, attemptKey: instance.idempotencyKey, expectedEpoch }, reuse);
      if (reused) return pass(reused as ScriptResult);
    }
    let execution: { id: string | null; worker: string | null } = { id: null, worker: null };
    const call = async (phase: ScriptRecoveryRequest["phase"]) => {
      const request: ScriptRecoveryRequest = { phase, idempotencyKey: instance.idempotencyKey, taskInstanceId: instance.id };
      // The legacy fields keep stage scripts written for `run: { type: script }` working unchanged.
      const input = {
        ...request, context,
        issue, workspace, repository: context.repository ? { ...context.repository, folder: resolveFilesystemPath(context.repository.folder) } : repository,
        runId: instance.idempotencyKey, stageId: instance.stage,
        attempt: context.run?.attempt, feedback: context.run?.feedback ?? null,
      };
      // Where a sandboxed step runs is known once its job is prepared; a step with `sandbox: false` is on the coordinator from the start.
      const record = recordStep(deps.store, deps.execution ?? localBackend, {
        itemId: String(issue.id), stageId: instance.stage, stepId: instance.id, attemptKey: instance.idempotencyKey, kind: "script",
        machine: config.sandbox === false ? { kind: "coordinator" } : null,
      });
      const backend = record.backend;
      execution = { id: record.id, worker: null };
      // What the code was when the step started; a step that cannot establish it adds no time to the Reports' unchanged-code check time.
      if (record.id !== null) {
        try {
          deps.store.stepExecutions().setCodeRef(record.id, await workingState(resolveFilesystemPath(folder), deps.repository.baseBranch));
        } catch (error) {
          log.warn("The code a script step ran on could not be recorded", { item: step.itemId, stage: step.stageId }, error);
        }
      }
      let imageReference: string | undefined;
      const prepare = async (): Promise<PreparedExecution> => {
      let prepared: PreparedExecution;
      if (config.sandbox === false) {
        prepared = await backend.script({
          confinement: "host", command: scriptCommand(config.script, config.interpreter),
          workingDirectory: resolveFilesystemPath(folder), environment: resolvePathEnvironment(variables),
        });
      } else {
        try {
          const job = await confined();
          if (job.confinement === "container") imageReference = job.image.reference;
          prepared = await backend.script(job);
        } catch (error) {
          if (error instanceof NoWorkerError) throw error;
          // A setup failure is infrastructure: it never runs the script on the host and records no result.
          throw new InfrastructureError(`script.run ${phase}: cannot start ${config.script} in the sandbox: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      }
      return prepared;
      };
      const runStep = async () => {
      const prepared = await prepare();
      const { container } = prepared;
      if (prepared.worker) execution.worker = prepared.worker.id;
      let failed = false;
      try {
        const request = container ? inContainer(input, workspace !== null) : resolveProcessInput(input);
        return await collectProcess(prepared.start(JSON.stringify(request)), {
          interruptGraceMs: deps.config?.settings?.interruptGraceMs ?? 10_000, signal: deps.signal,
        });
      } catch (error) {
        failed = true;
        if (error instanceof RunnerProcessError && error.exitCode === EX_TEMPFAIL) {
          throw new TransientScriptError(`script.run ${phase}: ${config.script} exited ${EX_TEMPFAIL} (temporary failure)${error.stderr.trim() ? `: ${tail(error.stderr)}` : ""}`, { cause: error });
        }
        if (error instanceof ExecutionLostError) throw new InfrastructureError(`script.run ${phase}: ${error.message}`, { cause: error });
        // The engines themselves exit 125 (the engine failed), 126 (the command cannot be invoked) and 127 (not found) when the container could not
        // start, and write nothing to stdout; a script that exits with one of them after producing output failed on its own.
        throwIfShellMissing(container, error, `script.run ${phase}: the podman container for ${config.script}`, imageReference);
        if (container && error instanceof RunnerProcessError && error.exitCode !== null && ENGINE_FAILURES.includes(error.exitCode) && error.stdout.trim() === "") {
          throw new InfrastructureError(`script.run ${phase}: the ${container.engine} container for ${config.script} could not start (exit ${error.exitCode})${error.stderr.trim() ? `: ${tail(error.stderr)}` : ""}`, { cause: error });
        }
        if (error instanceof RunnerProcessError) throw new InfrastructureError(`script.run ${phase} failed: ${error.message}`, { cause: error });
        // The engine client could not even be spawned.
        if (container) throw new InfrastructureError(`script.run ${phase}: the ${container.engine} container for ${config.script} could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        throw error;
      } finally {
        try {
          await prepared.close();
        } catch (error) {
          // A container that may still run must not be reported as a finished step; an earlier failure keeps its own error.
          if (container && !failed) throw new InfrastructureError(`script.run ${phase}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          if (container) log.warn("Container cleanup failed after a failed script step", { script: config.script }, error);
        }
      }
      };
      try {
        const output = await runStep();
        const killed = record.killedForMemory();
        record.end({});
        await keepOutput(deps, issue.id, record.id, output);
        return { ...output, killed, stopped: false as const };
      } catch (error) {
        await keepOutput(deps, issue.id, record.id, processOf(error));
        // A script that failed after the container killed one of its processes for memory is stopped for intervention, whatever its exit code says; its execution stays failed.
        const exited = failedExit(error);
        const killed = exited ? record.killedForMemory() : null;
        // A step that no worker could take did not run: it is tried again, and has no record.
        if (error instanceof NoWorkerError) { record.discard(); record.waitForWorker(); }
        else record.end({ error, signal: deps.signal });
        if (exited && killed) return { stdout: "", stderr: exited.stderr, exitCode: exited.exitCode, durationMs: 0, killed, stopped: true as const };
        throw error;
      }
    };
    // A step on a worker is kept only with the image its worker holds after the run (nothing is pulled to ask), and, when that was
    // asked before the run, only when it is the same: a tag that moved while the step prepared its image is not a success of either.
    const keep = async (state: ReuseState, executionId: string, ranOn: string | null, result: ScriptResult) => {
      try {
        let fingerprint = state.fingerprint;
        let worker: { id: string; imageId: string } | null = null;
        if (state.job?.confinement === "container") {
          const { job } = state;
          const after = ranOn ? await deps.execution?.imageOf?.({ ...job, image: { ...job.image, pull: "missing" } }, ranOn) : null;
          const before = state.image;
          if (!after || after.image === null || after.worker !== ranOn) return;
          if (before && (before.worker !== after.worker || (before.image !== null && before.image !== after.image) || JSON.stringify(before.limits) !== JSON.stringify(after.limits))) return;
          fingerprint = mixed(state.inputs, after.limits);
          worker = { id: after.worker, imageId: after.image };
        }
        deps.store.stepExecutions().keepResult({ ...step, expectedEpoch }, { executionId, fingerprint, worker, result });
      } catch (error) {
        if (error instanceof StaleEpochError) throw error;
        log.warn("The result of a script step could not be kept for reuse", { item: step.itemId, stage: step.stageId }, error);
      }
    };
    const stopForMemory = (killed: { memory: number | null } | null) => fail(memoryStopReason(instance.id, killed?.memory), { route: { stop: "needs-intervention" }, facts: { kind: "out-of-memory", memory: killed?.memory ? memoryLimitText(killed.memory) : null } });
    const launch = async (keepResult = true): Promise<{ stop: TaskResult } | { result: ScriptResult }> => {
      const { stdout, killed, stopped } = await call("apply");
      if (stopped) return { stop: stopForMemory(killed) };
      const interpret = () => {
        throwIfTransient(config.script, stdout);
        return toResult(config.recovery, parseOutput("script.run", "apply", applyOutput, stdout), null, tail(stdout));
      };
      // A kill that left no usable result, or a reported failure, is the memory limit's doing: the script is not sent back to its agent.
      const result = afterKill(killed, interpret);
      if (!result || (killed && !result.passed)) return { stop: stopForMemory(killed) };
      // Kept only for the execution that ended done with a script that reported success.
      if (keepResult && reuse && result.passed && execution.id) await keep(reuse, execution.id, execution.worker, result);
      return { result };
    };
    // A replay-safe step that fails in named tests is applied again before its failure is routed, within the repository's rerun budget,
    // and what its executions show about those tests is recorded. A step that cannot be repeated safely is never run by this policy.
    const apply = async () => {
      const flaky: ScriptFlaky = {
        deps, check: instance.id, folder, issueId: step.itemId, stageId: instance.stage, config, expectedEpoch,
        fingerprint: async () => {
          let job: Awaited<ReturnType<typeof confined>> | null = null;
          if (config.sandbox !== false) {
            try { job = await confined(); } catch { return null; }
          }
          return reuseInputs({ deps, stageId: instance.stage, itemId: step.itemId, folder, job, config });
        },
      };
      const track = config.recovery === "replay-safe" && !!deps.flakyTests;
      let before = track ? await flaky.fingerprint() : null;
      const first = await launch();
      if ("stop" in first) return first.stop;
      let result = first.result;
      if (!track) return pass(result);
      const limit = ciFlakyPolicy(deps.config.repositories?.[deps.repository.id]?.ci).maxReruns;
      let reruns = 0;
      for (;;) {
        const observation = await observeScriptExecution(flaky, result, `script:${execution.id ?? `${instance.idempotencyKey}:${reruns}`}`, before, instance.stage);
        if (result.passed || !observation.named || reruns >= limit || deps.signal?.aborted) break;
        // The first named failure is looked at once more; a failure that is only known flaky tests is repeated while the budget lasts.
        if (reruns > 0 && !observation.allKnown) break;
        reruns += 1;
        before = await flaky.fingerprint();
        // The retry's result is not kept for reuse: it was not started from the state the step's reuse check compared.
        const again = await launch(false);
        if ("stop" in again) return again.stop;
        result = again.result;
      }
      return pass(result);
    };

    const go = async () => {
      if (config.recovery === "replay-safe" || !instance.resumed) return apply();

      const { stdout, killed, stopped } = await call("observe");
      if (stopped) return stopForMemory(killed);
      const observation = afterKill(killed, () => parseOutput("script.run", "observe", observeOutput, stdout));
      if (!observation) return stopForMemory(killed);
      if (observation.state === "not-applied") return apply();
      if (observation.state === "indeterminate") {
        if (killed) return stopForMemory(killed);
        return fail(observation.reason, { route: { stop: "needs-intervention" } });
      }
      const applied = afterKill(killed, () => toResult("reconcile", applyOutput.parse(observation.result), observation.operationId, tail(stdout)));
      if (!applied || (killed && !applied.passed)) return stopForMemory(killed);
      return pass(applied);
    };
    try {
      return await go();
    } catch (error) {
      if (!(error instanceof NoWorkerError)) throw error;
      return waitForWorker(error);
    }
  },
};

const succeeded: TaskDefinition<z.output<typeof succeededConfig>> = {
  name: "script.succeeded",
  kind: "check",
  description: "Passes when the named `script.run` instance's captured result passed; otherwise fails with the script's reason (falling back to its summary) and output tail.",
  reads: ["script"],
  writes: [],
  invalidates: [],
  config: succeededConfig,
  run({ context, config }) {
    const result = context.script?.results[config.run];
    if (!result) return fail(`script ${config.run} has no result`);
    return result.passed ? pass() : fail(result.reason?.trim() || result.summary, { details: result.outputTail });
  },
};

export const scriptGroup = defineGroup<ScriptTaskDeps>("script", [run, succeeded]);
