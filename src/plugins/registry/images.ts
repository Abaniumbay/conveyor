// The OCI distribution API, which every image registry speaks: a tag names an index with one manifest
// per platform, or a single manifest. A registry's own module says where it is and how it names images.

import { createHash } from "node:crypto";
import { z } from "zod";

import type { ImagesPlugin } from "../../core/plugins";
import type { ImageDigestsResult, ImageRegistry } from "../../registry/types";
import { getDocument, registryFetch, type RegistryFetch } from "./http";
import { platformKey, requestedPlatformKey, type ImagePlatform } from "./image-platform";

export interface ImageRegistryDefinition {
  /** The host an image reference names the registry by. */
  type: string;
  /** Where the distribution API is served. */
  api: string;
  /** Where the registry hands out pull tokens, and the name it goes by there. */
  token: { url: string; service: string };
  /** The full repository of an image, for a registry with short names. */
  repository?(name: string): string;
  /** The page of a (full) repository. */
  page(repository: string): string;
}

const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];
const MANIFEST_TYPES = ["application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json"];
const ACCEPT = [...INDEX_TYPES, ...MANIFEST_TYPES].join(", ");

/** The registries answer an unknown image as they answer a private one: refused. */
const NO_SUCH_IMAGE = [401, 403, 404];
/** The registries themselves accept no manifest above 4 MiB. */
const MAX_BYTES = 8 * 1024 * 1024;

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const tokenSchema = z.object({ token: z.string().min(1) });
const platformSchema = z.object({ os: z.string().optional(), architecture: z.string().optional(), variant: z.string().optional() });
const indexSchema = z.object({ manifests: z.array(z.object({ mediaType: z.string().optional(), digest, platform: platformSchema.optional() })) });
const manifestSchema = z.object({ config: z.object({ digest }) });

interface PlatformManifest {
  platform: ImagePlatform;
  digest: string;
}

/** An answer the lookup cannot stand on. */
class UnreadableAnswer extends Error {}

/** Declares the plugin of one image registry. */
export function imagesPlugin(definition: ImageRegistryDefinition): ImagesPlugin {
  return { role: "images", type: definition.type, create: (context) => imageRegistry(definition, registryFetch(context)) };
}

function imageRegistry(definition: ImageRegistryDefinition, request: RegistryFetch): ImageRegistry {
  return {
    async digests({ repository: name, tag, platforms }) {
      const repository = definition.repository?.(name) ?? name;
      try {
        const image = await readImage(definition, request, repository, tag);
        return image ? choose(image, platforms, definition.page(repository)) : { found: false, reason: "image-not-found" };
      } catch (error) {
        if (error instanceof UnreadableAnswer) return { found: false, reason: "unreadable-answer" };
        throw error;
      }
    },
  };
}

/** The tag's digest and its manifests; null when the registry shows no such image. */
async function readImage({ api, token: { url, service } }: ImageRegistryDefinition, request: RegistryFetch, repository: string, tag: string) {
  const read = async (address: string, headers: Record<string, string>, notFound: readonly number[]) =>
    getDocument(request, address, { headers, notFound, maxBytes: MAX_BYTES });

  const granted = await read(`${url}?service=${service}&scope=repository:${repository}:pull`, { accept: "application/json" }, NO_SUCH_IMAGE);
  if (!granted) return null;
  const authorization = `Bearer ${parse(tokenSchema, granted.bytes).token}`;

  const served = await read(`${api}/v2/${repository}/manifests/${tag}`, { accept: ACCEPT, authorization }, NO_SUCH_IMAGE);
  if (!served) return null;
  const tagDigest = digestOf(served.bytes);
  const announced = served.headers.get("docker-content-digest");
  if (announced !== null && announced !== tagDigest) throw new UnreadableAnswer();

  const type = served.headers.get("content-type")?.split(";")[0]!.trim() ?? "";
  if (INDEX_TYPES.includes(type)) return { digest: tagDigest, manifests: indexed(served.bytes) };
  if (!MANIFEST_TYPES.includes(type)) throw new UnreadableAnswer();

  // A manifest on its own does not say what it runs on; the image's configuration does.
  const { config } = parse(manifestSchema, served.bytes);
  const configuration = (await read(`${api}/v2/${repository}/blobs/${config.digest}`, { authorization }, []))!;
  if (digestOf(configuration.bytes) !== config.digest) throw new UnreadableAnswer();
  return { digest: tagDigest, manifests: [{ platform: parse(platformSchema, configuration.bytes), digest: tagDigest }] };
}

function indexed(bytes: Buffer): PlatformManifest[] {
  return parse(indexSchema, bytes).manifests.flatMap((entry) =>
    // An index may hold another index, whose digest is not that of a platform's manifest.
    entry.platform && !INDEX_TYPES.includes(entry.mediaType ?? "") ? [{ platform: entry.platform, digest: entry.digest }] : []);
}

/** All requested platforms or none: a partial answer could pass for a complete one. */
function choose(image: { digest: string; manifests: PlatformManifest[] }, platforms: readonly string[], url: string): ImageDigestsResult {
  const matches = platforms.map((platform) => {
    const key = requestedPlatformKey(platform);
    const digests = image.manifests.filter((manifest) => key !== null && platformKey(manifest.platform) === key).map((manifest) => manifest.digest);
    return { platform, digests: [...new Set(digests)] };
  });
  const missing = matches.filter(({ digests }) => digests.length === 0);
  if (missing.length > 0) return { found: false, reason: "platform-not-published", platforms: missing.map(({ platform }) => platform) };
  const ambiguous = matches.filter(({ digests }) => digests.length > 1);
  if (ambiguous.length > 0) return { found: false, reason: "ambiguous-platform", platforms: ambiguous.map(({ platform }) => platform) };
  return { found: true, digest: image.digest, platforms: matches.map(({ platform, digests }) => ({ platform, digest: digests[0]! })), url };
}

const digestOf = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function parse<T>(schema: z.ZodType<T>, bytes: Buffer): T {
  try {
    return schema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {
    throw new UnreadableAnswer();
  }
}
