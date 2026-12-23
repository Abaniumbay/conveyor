// The `release` task group: Conveyor looks up published versions for an agent, which has no network
// path to them, with Conveyor's own credentials. Every answer is recorded on the item, so a version
// can be cited and checked later.

import { z } from "zod";

import type { ReleaseSource } from "../db/release-lookups";
import { defineGroup, fail, pass, type TaskDefinition } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import { releaseAnswers, RUN_LOOKUP_LIMIT } from "./release-answers";
import { RELEASE_SOURCES } from "./release-sources";
import { ReleaseLookupError, type ReleaseSourcePorts } from "./release-sources/source";
import { classifyUpstreamError } from "./upstream-error";

const MAX_VERSIONS = 20;

const [firstSource, ...otherSources] = RELEASE_SOURCES;

export const releaseLatestInput = z.object({
  source: z.discriminatedUnion("kind", [firstSource.input, ...otherSources.map((source) => source.input)]),
  includePrereleases: z.boolean().default(false),
  count: z.number().int().min(1).max(MAX_VERSIONS).default(1),
}).strict();

/** What the release group uses: the item's recorded lookups, the run that asks, and the ports sources reach upstream through. */
export interface ReleaseTaskDeps extends ReleaseSourcePorts, Pick<TaskDeps, "issueId" | "run" | "clock"> {
  store: Pick<TaskStore, "releaseLookups">;
}

type Deps = ReleaseTaskDeps;

const now = (deps: Deps) => deps.clock?.() ?? new Date();

const latest: TaskDefinition<unknown, z.output<typeof releaseLatestInput>, Deps> = {
  name: "release.latest",
  kind: "tool",
  description: `Look up the latest published version of a source; Conveyor asks the upstream itself. \`source\` is \`{ kind: "github", repository: "owner/name" }\` for a GitHub repository's releases, or \`{ kind, name }\` for a package, with the kind \`npm\`, \`pypi\`, \`crates\` (crates.io), \`pub\` (pub.dev) or \`espressif\` (its component registry; the name is \`namespace/name\`), or \`{ kind: "image", reference, platforms }\` for the digests of a public container image's tag on Docker Hub or \`ghcr.io\`, with the reference as \`registry/repository:tag\` (or \`repository:tag\` for Docker Hub) and the platforms as \`["linux/amd64", "linux/arm64"]\`. For a repository, returns the release GitHub marks as latest, or with \`count\` above 1 (at most ${MAX_VERSIONS}) the most recently published stable ones, newest first: a backport can come before the one marked latest. A GitHub version has its tag, the full commit SHA the tag points to, the release URL and its publish date. For a package, returns its highest stable version in the registry's own version order, or the \`count\` highest ones, highest first, never one that was yanked or retracted. A package version has its \`version\`, its page URL at the registry and, when the registry gives one, its publish date. \`includePrereleases\` also considers prereleases. For an image, returns the tag you name, not a newer one: its \`digest\` (of the image index, or of the manifest when the tag has a single one), the manifest digest of each requested platform in \`platforms\` and the image's page URL; it fails when one of the platforms is not published, and \`count\` and \`includePrereleases\` do not apply. The answer is recorded on the item under the returned \`lookupId\`. The same lookup made again within an hour gets the same answer: \`fetchedAt\` says when the upstream gave it. A run may make ${RUN_LOOKUP_LIMIT} calls, repeated ones included. A lookup that cannot be answered fails; it never returns a guess or an outdated answer.`,
  reads: [],
  writes: [],
  invalidates: [],
  input: releaseLatestInput,
  mutating: true,
  journal: false,
  async run({ deps, input }) {
    const { includePrereleases, count } = input!;
    const source = input!.source as ReleaseSource;
    const options = { includePrereleases, count };
    const kind = RELEASE_SOURCES.find((candidate) => candidate.kind === source.kind)!;
    const sourceName = kind.name(source);
    const lookups = deps.store.releaseLookups();
    const answers = releaseAnswers(lookups);
    if (deps.run && !answers.admit(deps.run.id)) {
      return fail(`this run has reached its lookup limit of ${RUN_LOOKUP_LIMIT} release.latest calls, so ${sourceName} was not looked up; release.listLookups returns what was already looked up for this item`);
    }
    let answer;
    try {
      // Parsing gave the source its schema's field order, so equal lookups have equal keys.
      answer = await answers.get(JSON.stringify([source, options]), () => now(deps), () => kind.lookup(source, options, deps));
    } catch (error) {
      if (error instanceof ReleaseLookupError) return fail(error.message);
      // The upstream's own text may hold anything, so only its status is passed on.
      const { status } = classifyUpstreamError(error);
      return fail(`the ${kind.kind} lookup of ${sourceName} could not be made${status === undefined ? "" : ` (HTTP ${status})`}; no version is known from it`);
    }
    const { versions, fetchedAt } = answer;
    const lookup = lookups.record(deps.issueId, {
      runId: deps.run?.id ?? null, source, sourceName, options, fetchedAt, recordedAt: answer.reused ? now(deps).toISOString() : fetchedAt, versions,
    });
    return pass({ lookupId: lookup.id, source, fetchedAt, versions });
  },
};

const listLookups: TaskDefinition<unknown, unknown, Deps> = {
  name: "release.listLookups",
  kind: "tool",
  description: "List the release lookups recorded on the current item, most recent first: each with its id, source, options, run, versions with their URLs, when the upstream answered (`fetchedAt`) and when the lookup was made (`recordedAt`).",
  reads: [],
  writes: [],
  invalidates: [],
  input: z.object({}).strict(),
  run({ deps }) {
    return pass({ lookups: deps.store.releaseLookups().list(deps.issueId) });
  },
};

export const releaseGroup = defineGroup<ReleaseTaskDeps>("release", [latest, listLookups]);
