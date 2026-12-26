// Reusing the result of a `script.run` step that opted in with `reuse: unchanged-inputs`: the step's last successful
// result stands while nothing it depends on changed. What it depends on is the code inputs (HEAD, the index, the working
// files that are tracked or not ignored, the merge base with the base branch, the script's own content) and its effective
// configuration (interpreter, settings, resolved image, resources, access lists, services, environment). Only digests are
// kept. When an input cannot be established the step runs: nothing here ever guesses.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import { resolvePodServices } from "../config/run-services";
import { resolveResources, resolveStepAccess, resolveStepImage } from "../config/run-access";
import { scriptRunVariables } from "../config/run-environment";
import { resolveFilesystemPath } from "../core/paths";
import { log } from "../log/logger";
import { workingState } from "../workspace/state";
import type { ScriptConfinement } from "../isolation/script-launch";
import type { ScriptTaskDeps } from "./script";

/** The one supported value of the `reuse` setting. */
export const REUSE_UNCHANGED_INPUTS = "unchanged-inputs";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** JSON with the keys of every object in order, so equal values digest alike. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1))) : inner);
}

/**
 * The digest of a file's content and permissions. Throws when it cannot be read or is not a regular file: an identity that
 * cannot be proved is not one, and opening a named pipe could wait for a writer (the open does not block, the type is checked
 * on the descriptor that is then read).
 */
function contentOf(file: string): string {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    return `${info.mode & 0o777}:${sha256(readFileSync(descriptor))}`;
  } finally {
    closeSync(descriptor);
  }
}

export interface ReuseInputs {
  deps: Pick<ScriptTaskDeps, "config" | "repository">;
  stageId: string;
  itemId: string;
  folder: string;
  /** The job the step would start, as its launch resolved it: what the launch itself uses is what is compared. Absent for a step on the host. */
  job: ScriptConfinement | null;
  config: {
    script: string;
    recovery: string;
    interpreter?: readonly string[] | undefined;
    readableFiles?: readonly string[] | undefined;
    sandbox?: boolean | undefined;
    settings?: Parameters<typeof resolveStepAccess>[2] & { environment?: Record<string, string | null> | undefined; image?: unknown; resources?: unknown; services?: readonly string[] | undefined } | undefined;
  };
}

/** What of a resolved launch can change what the script sees or does; nothing that differs from one attempt to the next. */
function launchOf(job: ScriptConfinement | null): unknown {
  if (!job) return null;
  if (job.confinement === "sandbox") return { confinement: job.confinement, egress: job.egress ?? null, runsScriptItself: job.runsScriptItself };
  return {
    confinement: job.confinement, egress: job.egress ?? null, engine: job.runtime.engine, image: job.image, interpreter: job.interpreter,
    cache: job.cache ?? null, resources: job.resources ?? null, hidden: job.hidden,
    grants: job.grants.map(({ target, readOnly }) => ({ target, readOnly })), services: job.remote?.services ?? null, user: job.user,
  };
}

/** What the step's inputs digest to; null when they cannot be established. */
export async function reuseInputs(input: ReuseInputs): Promise<string | null> {
  const { deps, config, stageId } = input;
  try {
    const at = { repositoryId: deps.repository.id, stageId };
    const step = { sandbox: config.sandbox, settings: config.settings as never };
    const image = resolveStepImage(deps.config, at, step);
    const folder = resolveFilesystemPath(input.folder);
    const variables = scriptRunVariables(deps.config, { repositoryId: deps.repository.id, itemId: input.itemId, stageId, step: config.settings?.environment });
    const configuration = {
      script: config.script, recovery: config.recovery, interpreter: config.interpreter ?? null, sandbox: config.sandbox ?? true, readableFiles: config.readableFiles ?? [],
      settings: config.settings ?? null, image: image ?? null,
      resources: image ? resolveResources(deps.config, at, step as never) : null,
      access: resolveStepAccess(deps.config, at, config.settings),
      services: image ? resolvePodServices(deps.config, { repositoryId: deps.repository.id, stageId }, step as never) : [],
      environment: variables, launch: launchOf(input.job),
    };
    const files = [config.script, ...(config.readableFiles ?? [])].map((file) => [file, contentOf(path.resolve(folder, file))]);
    return sha256(canonical({ code: await workingState(folder, deps.repository.baseBranch), files, configuration }));
  } catch (error) {
    log.warn("The inputs of a script step could not be established; it runs again", { item: input.itemId, stage: stageId }, error);
    return null;
  }
}
