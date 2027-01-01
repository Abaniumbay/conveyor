// `change.baseTestsRun`: runs the item's linked criterion tests once against the base branch's production code, in the
// scratch base copy of the worktree, confined like a `script.run` step of the stage, and records the JUnit outcome per
// case for the change head. It decides nothing: whether the stage passes is the exit gate's business.

import { lstat, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";

import { localBackend } from "../execution/local";
import { ExecutionLostError } from "../execution/types";
import { collectProcess, RunnerProcessError } from "../runner/json-process";
import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";
import { scriptRunVariables } from "../config/run-environment";
import { CONTAINER_WORKSPACE } from "../isolation/container-launch";
import { log } from "../log/logger";
import { transferGit } from "../workspace/transfer";
import { BaseCopyError, prepareBaseCopy } from "../workspace/base-copy";
import { junitCases, matchJunitCase } from "./change-criteria";
import type { BaseTestsRecord, ChangeContext } from "./context";
import type { CodeHost } from "../codehost/types";
import { defineGroup, fail, InfrastructureError, pass, type TaskArgs, type TaskDefinition, type TaskResult } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import { confinedScriptJob } from "./script-sandbox";
import { recordStep } from "./step-record";

/** What the base-test act uses: the stored item, its worktree and linked tests, the repository, the step record and the interrupt signal. */
export interface BaseTestsDeps extends Pick<TaskDeps, "config" | "repository" | "issueId" | "signal" | "execution"> {
  store: Pick<TaskStore, "getIssue" | "getActiveWorkspace" | "criterionTestEvidence" | "stepExecutions">;
}
type Deps = BaseTestsDeps;

/** What `docker run` and `podman run` exit with when the container could not be created or its command invoked. */
const ENGINE_FAILURES = [125, 126, 127];
const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const SETTING = "settings.baseTests";

/** The linked tests of the non-manual criteria that are not recorded as already satisfied on the base, each (file, name) once, in criterion order then link order. */
function linkedTests(evidence: ReturnType<Deps["store"]["criterionTestEvidence"]>): Array<{ criterionId: string; name: string; file: string }> {
  const seen = new Set<string>();
  const tests: Array<{ criterionId: string; name: string; file: string }> = [];
  for (const entry of evidence) {
    // A criterion recorded as already satisfied on the base branch has no test that can fail there.
    if (entry.manual || entry.baseSatisfiedReason) continue;
    for (const test of entry.tests) {
      const key = JSON.stringify([test.file, test.name]);
      if (seen.has(key)) continue;
      seen.add(key);
      tests.push({ criterionId: entry.criterionId, name: test.name, file: test.file });
    }
  }
  return tests;
}

/** The report the command wrote, or why it cannot be used. It is never read through a symlink or from outside the copy. */
async function readReport(folder: string, report: string): Promise<{ text: string } | { missing: true } | { unusable: string }> {
  const file = path.join(folder, report);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return { missing: true };
    throw error;
  }
  if (!info.isFile()) return { unusable: "it is not a regular file" };
  if (info.size > MAX_REPORT_BYTES) return { unusable: `it is larger than ${MAX_REPORT_BYTES} bytes` };
  // A directory on the way may itself be a link out of the copy.
  if (await realpath(file) !== path.join(await realpath(folder), report)) return { unusable: "its path leads out of the base copy" };
  return { text: await readFile(file, "utf8") };
}

/** Removes what is at the report path, only when the path really lies inside the copy (no symlinked directory on the way). */
async function removeTrackedReport(folder: string, report: string): Promise<void> {
  const file = path.join(folder, report);
  let parent;
  try {
    parent = await realpath(path.dirname(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return;
    throw error;
  }
  // When the way out leads elsewhere nothing is removed; the report is then rejected as unusable when read.
  if (parent !== path.join(await realpath(folder), path.dirname(report))) return;
  await rm(file, { recursive: true, force: true });
}

type BaseTestsSettings = NonNullable<TaskDeps["config"]["repositories"][string]["settings"]["baseTests"]>;

interface CommandRun {
  deps: Deps;
  instance: TaskArgs<Record<string, never>, unknown, Deps>["instance"];
  record: ReturnType<typeof recordStep>;
  settings: BaseTestsSettings;
  copy: { folder: string };
  repositoryFolder: string;
  itemId: string;
  tests: Array<{ name: string; file: string }>;
}

/** Starts the command confined in the copy. A setup failure never runs it on the host and records no result. */
async function startCommand({ deps, instance, record, settings, copy, repositoryFolder, itemId }: CommandRun) {
  const variables = scriptRunVariables(deps.config, { runId: instance.idempotencyKey, repositoryId: deps.repository.id, itemId, stageId: instance.stage, step: undefined });
  const script = path.resolve(resolveFilesystemPath(deps.config.root), settings.command);
  try {
    // `here`: the copy exists on this host only, so the step is never placed on a worker.
    return await record.backend.script(await confinedScriptJob({
      config: deps.config, repositoryId: deps.repository.id, repositoryFolder, workspace: copy.folder,
      stageId: instance.stage, instanceKey: `${instance.id}\0${instance.idempotencyKey}`,
      script, interpreter: settings.interpreter, readableFiles: undefined, step: undefined,
      env: variables, signal: deps.signal, here: true,
    }));
  } catch (error) {
    throw new InfrastructureError(`change.baseTestsRun: cannot start ${settings.command} in the sandbox: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** The exit status of a command that failed to complete cleanly, when that is an outcome; any other failure is thrown. */
function exitStatusOf(error: unknown, signal: AbortSignal | undefined, command: string, container: { engine: string } | undefined): number {
  if (signal?.aborted) throw error;
  if (error instanceof ExecutionLostError) throw new InfrastructureError(`change.baseTestsRun: ${error.message}`, { cause: error });
  if (container && error instanceof RunnerProcessError && error.exitCode !== null && ENGINE_FAILURES.includes(error.exitCode) && error.stdout.trim() === "") {
    throw new InfrastructureError(`change.baseTestsRun: the ${container.engine} container for ${command} could not start (exit ${error.exitCode})`, { cause: error });
  }
  if (!(error instanceof RunnerProcessError) || error.exitCode === null) {
    throw container ? new InfrastructureError(`change.baseTestsRun: the ${container.engine} container for ${command} could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error }) : error;
  }
  return error.exitCode;
}

/** Runs the command once and returns its exit status; failing tests make it exit non-zero, which is an outcome, read from the report. */
async function runCommand(run: CommandRun): Promise<number> {
  const { deps, settings, tests } = run;
  const prepared = await startCommand(run);
  const { container } = prepared;
  let exitCode = 0;
  try {
    const request = { tests: tests.map(({ file, name }) => ({ file, name })), report: settings.report };
    await collectProcess(prepared.start(JSON.stringify(request)), { interruptGraceMs: deps.config.settings.interruptGraceMs ?? 10_000, signal: deps.signal });
  } catch (error) {
    exitCode = exitStatusOf(error, deps.signal, settings.command, container);
  } finally {
    try {
      await prepared.close();
    } catch (error) {
      if (container) log.warn("Container cleanup failed after a base-test step", { script: settings.command }, error);
      else throw error;
    }
  }
  return exitCode;
}

const run: TaskDefinition<Record<string, never>, unknown, Deps> = {
  name: "change.baseTestsRun",
  kind: "act",
  description:
    "Runs the item's linked criterion tests once against the base branch's production code and records the result for the pushed change head. The repository's `settings.baseTests` (`command`, `report`, optional `interpreter` and `testFiles`) names the script that runs them: it is started once in a container on the coordinator (the root `settings.containerRuntime` and the effective image, with the mounts, network and variables of a `script.run` step of the stage; without either the step fails as an infrastructure error, and it never runs in Bubblewrap or on the host), with the base copy of the worktree as its working folder: every tracked file at the merge base with the base branch, except the linked test files and the files the change added or modified that match `testFiles`, which have their content at the change head. The script reads `{\"tests\": [{\"file\", \"name\"}], \"report\"}` on stdin (the linked tests of the non-manual criteria, each (file, name) once, in criterion order) and writes a JUnit report at `report`; a failing exit status is expected when tests fail and is not an error. The report is read only as a regular file inside the copy; a missing or unusable report, or one with no test cases, fails the step. The captured result `baseTests` holds the head and merge-base commits, the tests given (criterion id, name, file) and every case of the report (name, classname, outcome `passed`, `failed`, `errored` or `skipped`), or `not-configured` when the repository has no `settings.baseTests` (nothing runs). An item with no linked tests runs no command and records an empty list. The copy is removed afterwards. The step is recorded in the item's Activity.",
  reads: ["repository", "run"],
  writes: ["baseTests"],
  invalidates: [],
  async run({ context, deps, instance }: TaskArgs<Record<string, never>, unknown, Deps>): Promise<TaskResult> {
    const settings = deps.config.repositories[deps.repository.id]?.settings.baseTests;
    if (!settings) return pass({ status: "not-configured" } satisfies BaseTestsRecord);
    const issue = deps.store.getIssue(deps.issueId);
    if (!issue) throw new InfrastructureError(`issue ${deps.issueId} is not stored`);
    const activeWorkspace = deps.store.getActiveWorkspace(deps.issueId);
    if (!activeWorkspace) throw new InfrastructureError(`change.baseTestsRun: issue ${deps.issueId} has no worktree`);
    const worktree = resolveFilesystemPath(activeWorkspace.path);
    const repositoryFolder = resolveFilesystemPath(deps.repository.folder);
    const tests = linkedTests(deps.store.criterionTestEvidence(deps.issueId));

    const record = recordStep(deps.store, deps.execution ?? localBackend, {
      itemId: String(issue.id), stageId: instance.stage, stepId: instance.id, attemptKey: instance.idempotencyKey, kind: "script",
      machine: { kind: "coordinator" },
    });
    const step = async (): Promise<TaskResult> => {
      const git = await transferGit(worktree);
      const headSha = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
      const baseRef = `origin/${deps.repository.baseBranch}`;
      const mergeBaseSha = await git(["merge-base", headSha, baseRef]);
      const result = (cases: Extract<BaseTestsRecord, { status: "ran" }>["cases"]) => pass({ status: "ran", headSha, mergeBaseSha, tests, cases } satisfies BaseTestsRecord);
      // Nothing is linked: there is nothing to run against the base.
      if (tests.length === 0) return result([]);

      const patterns = (settings.testFiles ?? []).map((pattern) => new Bun.Glob(pattern));
      const changed = (await git(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=AM", mergeBaseSha, headSha])).split("\0").filter(Boolean);
      const keep = [...new Set([...tests.map((test) => test.file), ...changed.filter((file) => patterns.some((glob) => glob.match(file)))])];
      let copy;
      try {
        copy = await prepareBaseCopy({ worktree, headSha, baseRef, keep });
      } catch (error) {
        if (error instanceof BaseCopyError) return fail(`${SETTING}: cannot prepare the base copy: ${error.message}`);
        throw error;
      }
      try {
        // A report file tracked in the repository is not the command's output.
        // The copy's content is repository-controlled: a tracked symlink on the way must not lead the removal out of the copy.
        await removeTrackedReport(copy.folder, settings.report);
        const exitCode = await runCommand({ deps, instance, record, settings, copy, repositoryFolder, itemId: String(issue.id), tests });
        const exited = exitCode === 0 ? "" : ` (the command exited ${exitCode})`;
        const read = await readReport(copy.folder, settings.report);
        if ("missing" in read) return fail(`${SETTING}: the command wrote no JUnit report at ${settings.report}${exited}`);
        if ("unusable" in read) return fail(`${SETTING}: the report at ${settings.report} cannot be used: ${read.unusable}${exited}`);
        const cases = junitCases(read.text, settings.report);
        if ("error" in cases) return fail(`${SETTING}: ${cases.error}${exited}`);
        return result(cases.map(({ name, suite, outcome }) => ({ name, classname: suite, outcome })));
      } finally {
        await copy.release();
      }
    };
    try {
      const result = await step();
      record.end(result.status === "fail" ? { error: new Error(result.message), signal: deps.signal } : { signal: deps.signal });
      return result;
    } catch (error) {
      record.end({ error, signal: deps.signal });
      throw error;
    }
  },
};

/** What the base-test check uses: the repository setting, the stored evidence and the live change head. */
export interface BaseTestsFailedDeps extends Pick<TaskDeps, "config" | "repository" | "issueId"> {
  store: Pick<TaskStore, "criterionTestEvidence">;
  codeHost?: Pick<CodeHost, "getChange"> | null;
}

/** Splits the non-manual criteria into those skipped as already satisfied on the base and the linked tests that pass there. */
function passingOnBase(
  evidence: ReturnType<TaskStore["criterionTestEvidence"]>,
  recordedCases: Extract<BaseTestsRecord, { status: "ran" }>["cases"],
): { skipped: Array<{ criterionId: string; reason: string }>; passing: Array<{ criterionId: string; name: string; file: string }> } {
  const cases = recordedCases.map(({ name, classname, outcome }) => ({ name, suite: classname, outcome }));
  const skipped: Array<{ criterionId: string; reason: string }> = [];
  const passing: Array<{ criterionId: string; name: string; file: string }> = [];
  for (const entry of evidence) {
    if (entry.manual) continue;
    if (entry.baseSatisfiedReason) {
      skipped.push({ criterionId: entry.criterionId, reason: entry.baseSatisfiedReason });
      continue;
    }
    for (const test of entry.tests) {
      const matches = matchJunitCase(test.name, cases);
      if (matches.length === 1 && matches[0]!.outcome === "passed") passing.push({ criterionId: entry.criterionId, name: test.name, file: test.file });
    }
  }
  return { skipped, passing };
}

const failed: TaskDefinition<unknown, unknown, BaseTestsFailedDeps> = {
  name: "change.baseTestsFailed",
  kind: "check",
  description:
    "Fails when a linked test of a non-manual criterion passes against the base branch's production code, so it cannot prove the change. It reads the run `change.baseTestsRun` recorded and decides deterministically: a linked test passes on the base only when it matches exactly one JUnit case (by `name` or `classname#name`, case-sensitively) whose outcome is `passed`; a failed, errored, skipped, ambiguous or absent case counts as failing there. The failure lists every passing-on-base test as criterion id, test name and file. A criterion recorded as already satisfied on the base branch is skipped and listed with its reason. A run recorded for another head than the live change head, or no recorded run, fails; a repository without `settings.baseTests` passes and the result says the base run is not configured. It carries no route, so the stage's default gate retry returns the message to implementation.",
  observesExternal: true,
  reads: ["change", "baseTests"],
  writes: [],
  invalidates: [],
  async run({ context, deps }: TaskArgs<unknown, unknown, BaseTestsFailedDeps>): Promise<TaskResult> {
    if (!deps.config.repositories[deps.repository.id]?.settings.baseTests) return pass({ baseRun: "not configured" });
    const change: ChangeContext | null | undefined = context.change;
    if (!change) return fail("No change request exists yet");
    const host = deps.codeHost;
    if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
    const live = await host.getChange({ address: deps.repository.address, id: change.ref.id });
    const recorded = context.baseTests;
    if (!recorded || recorded.status !== "ran") return fail(`No base run is recorded for head ${live.headSha}; run change.baseTestsRun for it`);
    if (recorded.headSha !== live.headSha || change.headSha !== live.headSha) {
      return fail(`The base run was recorded for head ${recorded.headSha} but the change head is ${live.headSha}; run change.baseTestsRun for the current head`);
    }
    const { skipped, passing } = passingOnBase(deps.store.criterionTestEvidence(deps.issueId), recorded.cases);
    const skippedText = skipped.length > 0 ? ` Skipped as already satisfied on the base branch: ${skipped.map((entry) => `${entry.criterionId} (${entry.reason})`).join("; ")}.` : "";
    if (passing.length > 0) {
      const list = passing.map((test) => `${test.criterionId}: "${test.name}" in ${test.file}`).join("; ");
      return fail(`These linked tests pass on the base branch's production code, so they do not prove the change: ${list}. Make each one fail without the change.${skippedText}`, { details: { passing, skipped } });
    }
    return pass({ baseRun: "recorded", headSha: live.headSha, skipped });
  },
};

export const changeBaseTestsGroup = defineGroup<BaseTestsDeps & BaseTestsFailedDeps>("change", [run, failed]);
