import { z } from "zod";

import { defineReleaseSource, ReleaseLookupError } from "./source";

/** The registry of a reference that names none. */
const DEFAULT_REGISTRY = "docker.io";
const MAX_REFERENCE_LENGTH = 512;
const MAX_PLATFORMS = 20;

/**
 * `[registry/]repository:tag`, by the distribution specification's own rules. As in Docker, a first
 * part with a dot or a port, or `localhost`, is a registry. The parts become part of the request path,
 * so nothing else is let through; a digest is not a tag to look up.
 */
const REFERENCE = /^(?:(?<registry>localhost(?::\d+)?|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?|[a-z0-9-]+:\d+)\/)?(?<repository>[a-z0-9]+(?:(?:\.|__?|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:\.|__?|-+)[a-z0-9]+)*)*):(?<tag>[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/;

const referenceError = (issue: { input?: unknown }) => `'${String(issue.input)}' is not an image tag: give the reference as registry/repository:tag, or repository:tag for Docker Hub`;
const platformError = (issue: { input?: unknown }) => `'${String(issue.input)}' is not a platform: give it as os/architecture or os/architecture/variant, such as linux/amd64`;

/** A container image's tag, resolved to digests by the registry its reference names. */
export const imageReleaseSource = defineReleaseSource({
  input: z.object({
    kind: z.literal("image"),
    reference: z.string().max(MAX_REFERENCE_LENGTH, { error: referenceError }).regex(REFERENCE, { error: referenceError }),
    platforms: z.array(z.string().regex(/^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9.]+)?$/, { error: platformError })).min(1).max(MAX_PLATFORMS),
  }).strict(),
  name: (source) => source.reference,
  async lookup({ reference, platforms }, _options, { imageRegistries = {} }) {
    const { registry = DEFAULT_REGISTRY, repository, tag } = REFERENCE.exec(reference)!.groups as { registry?: string; repository: string; tag: string };
    if (!Object.hasOwn(imageRegistries, registry)) {
      throw new ReleaseLookupError(`image ${reference} cannot be looked up: the registry ${registry} is not supported (supported: ${Object.keys(imageRegistries).join(", ") || "none"})`);
    }
    const result = await imageRegistries[registry]!.digests({ repository, tag, platforms });
    if (result.found) return [{ tag, digest: result.digest, platforms: result.platforms, url: result.url }];
    switch (result.reason) {
      case "image-not-found":
        throw new ReleaseLookupError(`image ${reference} was not found on ${registry}, or is not public`);
      case "platform-not-published":
        throw new ReleaseLookupError(`image ${reference} is not published for ${result.platforms.join(", ")}`);
      case "ambiguous-platform":
        throw new ReleaseLookupError(`image ${reference} has several manifests for ${result.platforms.join(", ")}, so no single digest can be given`);
      case "unreadable-answer":
        throw new ReleaseLookupError(`the answer of ${registry} for image ${reference} could not be read as an image manifest; no digest is known from it`);
    }
  },
});
