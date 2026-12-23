import { compareVersions, parseVersion } from "../../release/semver";
import type { VersionOrder } from "./registry";

interface SemanticVersion {
  core: string;
  /** Espressif's `~N`: a new revision of the same version. */
  revision: number;
  /** With its leading hyphen, or empty. */
  prerelease: string;
  build: string | null;
}

const PARTS = /^(\d+\.\d+\.\d+)(?:~(\d+))?(-[0-9A-Za-z.-]+)?(?:\+([0-9A-Za-z.-]+))?$/;

/** Orders two dotted suffixes the way semver orders prereleases; none sorts first. */
const compareSuffix = (left: string | null, right: string | null) =>
  compareVersions(`0.0.0-0${left === null ? "" : `.${left}`}`, `0.0.0-0${right === null ? "" : `.${right}`}`);

/**
 * Semver's order, with what these registries add to it: Espressif's revisions, and build metadata,
 * which semver ignores but pub.dev and Cargo order last (`1.0.0+2` follows `1.0.0+1`).
 */
export const semverOrder: VersionOrder<SemanticVersion> = {
  parse(version) {
    const match = PARTS.exec(version);
    if (!match || !parseVersion(match[1]!)) return null;
    return { core: match[1]!, revision: Number(match[2] ?? 0), prerelease: match[3] ?? "", build: match[4] ?? null };
  },
  isPrerelease: ({ prerelease }) => prerelease !== "",
  compare: (left, right) =>
    compareVersions(left.core, right.core)
    || left.revision - right.revision
    || compareVersions(`0.0.0${left.prerelease}`, `0.0.0${right.prerelease}`)
    || compareSuffix(left.build, right.build),
};
