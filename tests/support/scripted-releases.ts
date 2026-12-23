// GitHub's release and tag endpoints, scripted at the transport: the outer edge of a release lookup.

import { createHash } from "node:crypto";

import { GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";

export interface ScriptedRelease {
  tag_name: string;
  html_url: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
}

type Target = { type: string; sha: string };

export interface ScriptedRepository {
  /** In GitHub's listing order. */
  releases: ScriptedRelease[];
  /** The tag GitHub marks as latest; by default the first stable release listed. */
  latest?: string;
  /** Tags that are not lightweight tags of `commitOf(tag)`; a null ref does not exist. */
  tags?: { refs: Record<string, Target | null>; objects: Record<string, Target> };
}

/** The commit a scripted lightweight tag points to. */
export const commitOf = (tag: string): string => createHash("sha1").update(tag).digest("hex");

export const release = (tag: string, publishedAt: string | null, flags: { draft?: boolean; prerelease?: boolean } = {}): ScriptedRelease => ({
  tag_name: tag, html_url: `https://github.com/owner/my-app/releases/tag/${tag}`, published_at: publishedAt, draft: false, prerelease: false, ...flags,
});

/** An annotated tag: the ref names the first tag object, each names the next, and the last names the commit. */
export function annotated(tag: string, objects: string[], commit: string): NonNullable<ScriptedRepository["tags"]> {
  return {
    refs: { [tag]: { type: "tag", sha: objects[0]! } },
    objects: Object.fromEntries(objects.map((sha, index) => {
      const next = objects[index + 1];
      return [sha, next === undefined ? { type: "commit", sha: commit } : { type: "tag", sha: next }];
    })),
  };
}

/** One page of a list, by GitHub's `per_page` and `page` with their defaults. */
function pageOf<T>(entries: readonly T[], query: string): T[] {
  const parameters = new URLSearchParams(query);
  const size = Number(parameters.get("per_page") ?? 30);
  const page = Number(parameters.get("page") ?? 1);
  return entries.slice((page - 1) * size, page * size);
}

export class ScriptedReleases implements GitHubTransport {
  readonly paths: string[] = [];
  /** Set to make every request fail this way. */
  failure: Error | null = null;

  constructor(private readonly repositories: Record<string, ScriptedRepository>) {}

  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.paths.push(request.path);
    if (this.failure) throw this.failure;
    const answer = this.answer(request.path);
    if (answer === null) throw new GitHubTransportError(`GitHub API GET ${request.path} failed: HTTP 404 Not Found`, 1, "HTTP 404");
    return answer as T;
  }

  private answer(path: string): unknown {
    const [, name, rest] = /^repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path) ?? [];
    const repository = this.repositories[name ?? ""];
    if (!repository || rest === undefined) return null;
    if (rest === "releases/latest") {
      const stable = repository.releases.filter((entry) => !entry.draft && !entry.prerelease);
      return (repository.latest === undefined ? stable[0] : stable.find((entry) => entry.tag_name === repository.latest)) ?? null;
    }
    if (rest.startsWith("releases?")) return pageOf(repository.releases, rest.slice("releases?".length));
    if (rest.startsWith("git/ref/tags/")) {
      const tag = decodeURIComponent(rest.slice("git/ref/tags/".length));
      const scripted = repository.tags?.refs[tag];
      if (scripted === null) return null;
      return { object: scripted ?? { type: "commit", sha: commitOf(tag) } };
    }
    if (rest.startsWith("git/tags/")) {
      const target = repository.tags?.objects[rest.slice("git/tags/".length)];
      return target ? { object: target } : null;
    }
    return null;
  }
}
