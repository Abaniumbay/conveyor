// Which of an image's manifests is meant by a platform such as `linux/arm64`.

/** A platform as an image index or image configuration describes it. */
export interface ImagePlatform {
  os?: string | undefined;
  architecture?: string | undefined;
  variant?: string | undefined;
}

/** The variant an architecture has when none is named, so that `linux/arm64` and `linux/arm64/v8` are one platform. */
const DEFAULT_VARIANTS: Record<string, string> = { amd64: "v1", arm: "v7", arm64: "v8" };

/** One spelling per platform; null for an attestation (`unknown/unknown`) or an entry that names no platform. */
export function platformKey({ os, architecture, variant }: ImagePlatform): string | null {
  if (!os || !architecture || os === "unknown" || architecture === "unknown") return null;
  return [os, architecture, variant || DEFAULT_VARIANTS[architecture] || ""].join("/");
}

/** Reads `os/architecture[/variant]`. */
export function requestedPlatformKey(platform: string): string | null {
  const [os, architecture, variant] = platform.split("/");
  return platformKey({ os, architecture, variant });
}
