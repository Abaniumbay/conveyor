// `change.qualityPassed`: an opt-in gate check that reads the head-bound CI quality report and
// fails with implementation feedback when the report is missing, ambiguous, unusable or has failed
// checks. It is read-only: the repository defines the rules; the report's statuses decide.

import { readQualityEvidence, type QualityReport } from "../app/ci-quality-report";
import type { CodeHost } from "../codehost/types";
import { changeTopic, ciTopic } from "../events/topics";
import type { ChangeContext } from "./context";
import { defineGroup, fail, InfrastructureError, pass, pending, type TaskArgs, type TaskDefinition } from "./contract";
import type { TaskDeps } from "./deps";

/** What the check uses: the repository's CI configuration and provider, and the code host's live change. */
export type ChangeQualityDeps = Pick<TaskDeps, "config" | "repository" | "issueId"> & {
  codeHost?: Pick<CodeHost, "getChange"> | null;
  ci?: Pick<NonNullable<TaskDeps["ci"]>, "provider">;
};

const NO_CHANGE = "No change request exists yet";
const NOT_CONFIGURED = "Skipped: no quality report is configured for this repository";
/** Violations shown for each failed check. */
const MAX_VIOLATIONS_SHOWN = 20;
/** Upper bound of the whole failure message, leaving room for the largest accepted report's identities and summaries. */
const MAX_MESSAGE = 150_000;

type FailedCheck = QualityReport["checks"][number];

function waitFor(address: string, change: ChangeContext, head: string) {
  const topics = [ciTopic(address, head), ...(change.ref.number !== null ? [changeTopic(address, change.ref.number)] : [])];
  return { waitFor: { topics, kind: "ci" as const } };
}

function violationLine(violation: FailedCheck["violations"][number]): string {
  return `${violation.file}${violation.line === undefined ? "" : `:${violation.line}`} ${violation.message}`;
}

/** Every failed check keeps its id, title and summary; violations are shed, in report order, to stay within the bound. */
function failedChecksMessage(failed: FailedCheck[]): string {
  const heads = failed.map((check) => `- ${check.id} (${check.title}): ${check.summary}`);
  const header = `The quality report for the current head has ${failed.length} failed ${failed.length === 1 ? "check" : "checks"}:`;
  let budget = MAX_MESSAGE - header.length - heads.reduce((sum, head) => sum + head.length + 1, 0);
  const blocks = failed.map((check, index) => {
    const lines: string[] = [];
    for (const violation of check.violations.slice(0, MAX_VIOLATIONS_SHOWN)) {
      const line = `    ${violationLine(violation)}`;
      if (line.length + 1 > budget) break;
      budget -= line.length + 1;
      lines.push(line);
    }
    const omitted = check.violations.length - lines.length;
    if (omitted > 0) lines.push(`    ... and ${omitted} more ${omitted === 1 ? "violation" : "violations"} omitted`);
    return [heads[index]!, ...lines].join("\n");
  });
  return [header, ...blocks].join("\n");
}

const qualityPassed: TaskDefinition<unknown, unknown, ChangeQualityDeps> = {
  name: "change.qualityPassed",
  kind: "check",
  description: "Opt-in gate check for repositories with a `ci.quality` locator and CI enabled (required or advisory). Waits until the current head's CI has settled (unrelated advisory checks need not be green), then reads the head-bound quality report: a missing, ambiguous or unusable report fails, as does a report with a failed check; the failure lists each failed check by id, title and summary with up to 20 violations as `file:line message` (`file message` without a line). Passes when the locator is absent or CI is disabled. It never writes a quality record.",
  observesExternal: true,
  reads: ["change", "ci"],
  writes: [],
  invalidates: [],
  defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
  async run({ context, deps }: TaskArgs<unknown, unknown, ChangeQualityDeps>) {
    const settings = deps.config.repositories[deps.repository.id]?.ci;
    const locator = settings?.quality;
    if (!locator || settings.mode === "disabled" || context.repository?.ciMode === "disabled") return pass({ message: NOT_CONFIGURED });
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const ci = context.ci;
    const address = deps.repository.address;
    if (!ci || ci.headSha !== change.headSha || ci.awaitingStart.length > 0 || ci.runs.some((run) => run.state === "queued" || run.state === "running")) {
      return pending(`Quality report verification is waiting for CI for the current change head ${change.headSha}`, waitFor(address, change, change.headSha));
    }
    const host = deps.codeHost;
    if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
    const liveHead = async (): Promise<string> => {
      try {
        return (await host.getChange({ address, id: change.ref.id })).headSha;
      } catch (error) {
        if (error instanceof InfrastructureError) throw error;
        throw new InfrastructureError(`The current head of the change could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    };
    const moved = (to: string) => pending(`Change head moved from ${change.headSha} to ${to}; waiting for CI for the new head`, waitFor(address, change, to));
    const live = await liveHead();
    if (live !== change.headSha) return moved(live);
    const provider = deps.ci?.provider();
    if (!provider) throw new InfrastructureError(`No CI provider is available to read the quality report of ${deps.repository.id}`);
    const evidence = await readQualityEvidence(
      provider,
      { repository: address, changeId: String(change.ref.number ?? change.ref.id), url: change.url },
      live,
      ci.runs.map((run) => ({ id: run.id, name: run.name, url: run.url, state: run.state, canRerun: run.rerunnable, hasLog: run.hasLog })),
      locator,
    );
    const after = await liveHead();
    if (after !== live) return moved(after);
    switch (evidence.kind) {
      case "none":
        return fail(`No quality report matched artifact "${locator.artifact}" and path "${locator.path}" for CI head ${live}`);
      case "multiple":
        return fail(`The quality report is ambiguous: ${evidence.count} files matched artifact "${locator.artifact}" and path "${locator.path}" for CI head ${live}: ${evidence.paths.join(", ")}. Make exactly one file match.`);
      case "unusable":
        return fail(evidence.reason);
      case "valid": {
        const failed = evidence.report.checks.filter((check) => check.status === "fail");
        return failed.length === 0 ? pass({ checks: evidence.report.checks.length, headSha: live }) : fail(failedChecksMessage(failed));
      }
    }
  },
};

export const qualityGroup = defineGroup<ChangeQualityDeps>("change", [qualityPassed]);
