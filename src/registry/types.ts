// The registry ports: what a public registry has published of a package, or under a container image's
// tag. One implementation per registry: a plugin of the `packages` role (npm, PyPI, …) or of the
// `images` role (Docker Hub, ghcr.io).

/** One published version of a package. */
export interface PackageVersion {
  version: string;
  /** The version's page at the registry. */
  url: string;
  /** Left out when the registry gives no date. */
  publishedAt?: string;
}

export type PackageVersionsResult =
  /** Highest version first, in the registry's own version order. */
  | { found: true; versions: PackageVersion[] }
  | {
    found: false;
    reason:
      | "package-not-found"
      /** Nothing is published, or all of it was yanked, retracted or unpublished. */
      | "no-versions"
      | "no-stable-version"
      /** The registry answered with something that is not a list of versions. */
      | "unreadable-answer";
  };

export interface PackageRegistry {
  /**
   * The highest `count` versions of a package, never one its author withdrew (yanked or retracted), and
   * prereleases only when asked for. Reads the registry afresh; throws when it could not be asked.
   */
  latestVersions(input: { name: string; includePrereleases: boolean; count: number }): Promise<PackageVersionsResult>;
  /** When one published version of a package was published, as the registry dates it; null when the registry has no such version or gives no date. Throws when it could not be asked. */
  publishedAt(input: { name: string; version: string }): Promise<string | null>;
}

/** A tag of a public image, as the registry that holds it names both. */
export interface ImageTag {
  repository: string;
  tag: string;
}

export type ImageDigestsResult =
  | {
    found: true;
    /** What the tag names: the image's index, or its manifest when it has a single one. */
    digest: string;
    /** The manifest digest of each requested platform, in the order asked for. */
    platforms: Array<{ platform: string; digest: string }>;
    /** The image's page. */
    url: string;
  }
  /** The registry has no such image or tag, or shows it only to those with access: it does not say which. */
  | { found: false; reason: "image-not-found" }
  /** `ambiguous-platform`: several manifests fit it, such as one per Windows version. */
  | { found: false; reason: "platform-not-published" | "ambiguous-platform"; platforms: string[] }
  /** The registry answered with something that is not a manifest, or that does not match its own digest. */
  | { found: false; reason: "unreadable-answer" };

export interface ImageRegistry {
  /**
   * Resolves an image tag to its digest and that of every requested platform (`os/architecture[/variant]`),
   * or to nothing when one of them is missing. Reads the registry afresh; throws when it could not be asked.
   */
  digests(input: ImageTag & { platforms: readonly string[] }): Promise<ImageDigestsResult>;
}
