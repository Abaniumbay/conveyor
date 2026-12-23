// Every kind of source `release.latest` can look up. A new kind is a module plus an entry here.

import { githubReleaseSource } from "./github";
import { imageReleaseSource } from "./image";
import { packageReleaseSources } from "./packages";
import type { ReleaseSourceKind } from "./source";

export const RELEASE_SOURCES: readonly [ReleaseSourceKind, ...ReleaseSourceKind[]] = [githubReleaseSource, ...packageReleaseSources, imageReleaseSource];
