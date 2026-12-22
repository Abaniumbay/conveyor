// Docker Hub and ghcr.io, scripted at the HTTP edge: anonymous pull tokens, manifests and blobs.

import { createHash } from "node:crypto";

import type { ScriptedAnswer } from "./registry-world";

export const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
export const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
export const DOCKER_LIST = "application/vnd.docker.distribution.manifest.list.v2+json";
export const DOCKER_MANIFEST = "application/vnd.docker.distribution.manifest.v2+json";

export const HUB = { api: "https://registry-1.docker.io", token: "https://auth.docker.io/token?service=registry.docker.io" };
export const GHCR = { api: "https://ghcr.io", token: "https://ghcr.io/token?service=ghcr.io" };
export type ImageHost = typeof HUB;

export const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
/** A digest that is easy to tell apart in a failure. */
export const digestOf = (letter: string) => `sha256:${letter.repeat(64)}`;

export const tokenUrl = (host: ImageHost, repository: string) => `${host.token}&scope=repository:${repository}:pull`;
export const manifestUrl = (host: ImageHost, repository: string, tag: string) => `${host.api}/v2/${repository}/manifests/${tag}`;

export interface IndexEntry { digest: string; platform?: { os: string; architecture: string; variant?: string }; mediaType?: string }
export const entry = (platform: string, digest: string): IndexEntry => {
  const [os, architecture, variant] = platform.split("/") as [string, string, string?];
  return { digest, mediaType: OCI_MANIFEST, platform: { os, architecture, ...(variant ? { variant } : {}) } };
};
export const attestation = (digest: string): IndexEntry => entry("unknown/unknown", digest);

export interface Served { body: string; type: string; announced?: string | null }
export const index = (...manifests: IndexEntry[]): Served => ({ type: OCI_INDEX, body: JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests }) });

/** What the registry serves for one tag, given only to a caller with the repository's token that accepts every manifest type. */
export function imageTag(host: ImageHost, repository: string, tag: string, { body, type, announced }: Served, blobs: string[] = []): Record<string, ScriptedAnswer> {
  const token = `pull-${sha256(repository).slice(7, 19)}`;
  const refused = () => Response.json({ errors: [{ code: "UNAUTHORIZED" }] }, { status: 401 });
  const digest = announced === undefined ? sha256(body) : announced;
  return {
    [tokenUrl(host, repository)]: { respond: ({ authorization }) => authorization === undefined ? Response.json({ token }) : refused() },
    [manifestUrl(host, repository, tag)]: { respond: ({ authorization, accept }) => {
      if (authorization !== `Bearer ${token}`) return refused();
      const accepted = accept?.split(", ") ?? [];
      if (![OCI_INDEX, OCI_MANIFEST, DOCKER_LIST, DOCKER_MANIFEST].every((wanted) => accepted.includes(wanted))) return Response.json({ errors: [{ code: "MANIFEST_UNKNOWN" }] }, { status: 404 });
      return new Response(body, { headers: { "content-type": type, ...(digest === null ? {} : { "docker-content-digest": digest }) } });
    } },
    ...Object.fromEntries(blobs.map((blob) => [`${host.api}/v2/${repository}/blobs/${sha256(blob)}`, {
      respond: ({ authorization }: Record<string, string>) => authorization === `Bearer ${token}` ? new Response(blob) : refused(),
    }])),
  };
}

/** A tag with one manifest and no index; its platform is only in the image's configuration. */
export function singleImage(host: ImageHost, repository: string, tag: string, configuration: unknown, type = OCI_MANIFEST) {
  const config = JSON.stringify(configuration);
  const body = JSON.stringify({ schemaVersion: 2, mediaType: type, config: { digest: sha256(config), size: config.length }, layers: [] });
  return { answers: imageTag(host, repository, tag, { body, type }, [config]), digest: sha256(body) };
}
