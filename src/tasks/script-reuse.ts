// Reusing the result of a `script.run` step that opted in with `reuse: unchanged-inputs`: the step's last successful
// result stands while nothing it depends on changed. What it depends on is the code inputs (HEAD, the index, the working
// files that are tracked or not ignored, the merge base with the base branch, the script's own content) and its effective
// configuration (interpreter, settings, resolved image, resources, access lists, services, environment). Only digests are
// kept. When an input cannot be established the step runs: nothing here ever guesses.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { resolvePodServices } from "../config/run-services";
import { resolveResources, resolveStepAccess, resolveStepImage } from "../config/run-access";
import { scriptRunVariables } from "../config/run-environment";
import { resolveFilesystemPath } from "../core/paths";
import { log } from "../log/logger";
import { workingState } from "../workspace/state";
import type { ScriptTaskDeps } from "./script";

/** The one supported value of the `reuse` setting. */
export const REUSE_UNCHANGED_INPUTS = "unchanged-inputs";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

/** JSON with the keys of every object in order, so equal values digest alike. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1))) : inner);
}

/** The digest of a file's content; a marker for one that cannot be read, so its appearing or vanishing changes the digest. */
function contentOf(file: string): string {
  try {
    return sha256(readFileSync(file));
  } catch {
    return "unreadable";
  }
}

export interface ReuseInputs {
  deps: Pick<ScriptTaskDeps, "config" | "repository">;
  stageId: string;
  itemId: string;
  folder: string;
  config: {
    script: string;
    interpreter?: readonly string[] | undefined;
    readableFiles?: readonly string[] | undefined;
    sandbox?: boolean | undefined;
    settings?: Parameters<typeof resolveStepAccess>[2] & { environment?: Record<string, string | null> | undefined; image?: unknown; resources?: unknown; services?: readonly string[] | undefined } | undefined;
  };
}

/** What the step's inputs digest to, and the image it would start from; null when they cannot be established or the step cannot be told to be unchanged. */
export async function reuseInputs(input: ReuseInputs): Promise<{ fingerprint: string; image: { reference: string } | null } | null> {
  const { deps, config, stageId } = input;
  try {
    const at = { repositoryId: deps.repository.id, stageId };
    const step = { sandbox: config.sandbox, settings: config.settings as never };
    const image = resolveStepImage(deps.config, at, step);
    // What a pull gives is only known by pulling: a step that always pulls is run again.
    if (image?.pull === "always") return null;
    const folder = resolveFilesystemPath(input.folder);
    const variables = scriptRunVariables(deps.config, { repositoryId: deps.repository.id, itemId: input.itemId, stageId, step: config.settings?.environment });
    const configuration = {
      script: config.script, interpreter: config.interpreter ?? null, sandbox: config.sandbox ?? true, readableFiles: config.readableFiles ?? [],
      settings: config.settings ?? null, image: image ?? null,
      resources: image ? resolveResources(deps.config, at, step as never) : null,
      access: resolveStepAccess(deps.config, at, config.settings),
      services: image ? resolvePodServices(deps.config, { repositoryId: deps.repository.id, stageId }, step as never) : [],
      environment: variables,
    };
    const files = [config.script, ...(config.readableFiles ?? [])].map((file) => [file, contentOf(path.resolve(folder, file))]);
    return {
      fingerprint: sha256(canonical({ code: await workingState(folder, deps.repository.baseBranch), files, configuration })),
      image: image ? { reference: image.reference } : null,
    };
  } catch (error) {
    log.warn("The inputs of a script step could not be established; it runs again", { item: input.itemId, stage: stageId }, error);
    return null;
  }
}
