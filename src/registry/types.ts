// The package registry port: what a public registry has published of a package. One implementation per
// registry (npm, PyPI, …), each a plugin of the `packages` role.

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
}
