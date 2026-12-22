import { z } from "zod";

import { defineReleaseSource, ReleaseLookupError } from "./source";

/** npm's own limit, and longer than any other registry's. */
const MAX_NAME_LENGTH = 214;

/**
 * A package's versions, read by the registry plugin of the same type. The name becomes part of the
 * request path, so only a name the registry could have is let through.
 */
function packageSource<K extends string>(definition: { kind: K; registry: string; name: RegExp; expected: string }) {
  const { kind, registry, expected } = definition;
  const error = (issue: { input?: unknown }) => `'${String(issue.input)}' is not the name of a package on ${registry}: the name must be ${expected}`;
  return defineReleaseSource({
    input: z.object({ kind: z.literal(kind), name: z.string().max(MAX_NAME_LENGTH, { error }).regex(definition.name, { error }) }).strict(),
    name: (source) => source.name,
    async lookup({ name }, options, { packageRegistries }) {
      const packages = packageRegistries?.[kind];
      if (!packages) throw new ReleaseLookupError(`${registry} package ${name} cannot be looked up: no plugin for ${registry} is available`);
      const result = await packages.latestVersions({ name, ...options });
      if (result.found) return result.versions;
      switch (result.reason) {
        case "package-not-found":
          throw new ReleaseLookupError(`${registry} has no package ${name}`);
        case "no-versions":
          throw new ReleaseLookupError(`${registry} package ${name} has no version that is still offered`);
        case "no-stable-version":
          throw new ReleaseLookupError(`${registry} package ${name} has no stable version; set includePrereleases to get its prereleases`);
        case "unreadable-answer":
          throw new ReleaseLookupError(`the answer of ${registry} for package ${name} could not be read as a list of versions; no version is known from it`);
      }
    },
  });
}

export const packageReleaseSources = [
  packageSource({
    kind: "npm", registry: "npm", expected: "'name' or '@scope/name'",
    name: /^(?:@[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/,
  }),
  packageSource({ kind: "pypi", registry: "PyPI", expected: "letters, digits, '.', '_' and '-'", name: /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/ }),
  packageSource({ kind: "crates", registry: "crates.io", expected: "letters, digits, '_' and '-'", name: /^[A-Za-z][A-Za-z0-9_-]*$/ }),
  packageSource({ kind: "pub", registry: "pub.dev", expected: "letters, digits and '_'", name: /^[A-Za-z_][A-Za-z0-9_]*$/ }),
  packageSource({ kind: "espressif", registry: "Espressif", expected: "'namespace/name'", name: /^[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/ }),
];
