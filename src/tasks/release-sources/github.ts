import { z } from "zod";

import { defineReleaseSource, ReleaseLookupError } from "./source";

/** A repository's releases, read by the code host with Conveyor's own credentials. */
export const githubReleaseSource = defineReleaseSource({
  input: z.object({
    kind: z.literal("github"),
    // Neither part may be "." or "..", which would name another API path.
    repository: z.string().regex(/^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/, "give the repository as owner/name"),
  }).strict(),
  name: (source) => source.repository,
  async lookup({ repository }, options, { codeHost }) {
    if (!codeHost?.listReleases) throw new ReleaseLookupError(`${repository} cannot be looked up: no code host that lists releases is available`);
    const result = await codeHost.listReleases({ repository, ...options });
    if (result.found) return result.releases;
    switch (result.reason) {
      case "repository-not-found":
        throw new ReleaseLookupError(`GitHub repository ${repository} was not found, or Conveyor cannot read it`);
      case "no-releases":
        throw new ReleaseLookupError(`GitHub repository ${repository} has no releases`);
      case "no-stable-release":
        throw new ReleaseLookupError(`GitHub repository ${repository} has no stable release; set includePrereleases to get its prereleases`);
      case "unresolved-tag":
        throw new ReleaseLookupError(`GitHub repository ${repository}: the tag ${result.tag} of a release could not be resolved to a commit`);
    }
  },
});
