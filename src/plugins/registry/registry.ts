// What every package registry does with its answer: drop what was withdrawn, order the rest, and
// return the highest versions. A registry's own module says where to ask and how to read the answer.

import { z } from "zod";

import type { PackagesPlugin } from "../../core/plugins";
import type { PackageRegistry, PackageVersion } from "../../registry/types";
import { getJson, registryFetch, type RegistryFetch } from "./http";

/** A version as the registry lists it. */
export interface ListedVersion {
  version: string;
  /** Yanked or retracted. */
  withdrawn: boolean;
  /** The registry's publish date, whatever it holds. */
  published: unknown;
}

/** How the versions of a registry are read and compared. */
export interface VersionOrder<V> {
  /** Null for text that is not a version, which has no place in the order. */
  parse(version: string): V | null;
  isPrerelease(version: V): boolean;
  /** Negative, zero or positive as `left` sorts before, equal to, or after `right`. */
  compare(left: V, right: V): number;
}

export interface RegistryDefinition<V> {
  type: string;
  /** The JSON document that lists a package's versions. */
  url(name: string): string;
  /** Reads that document. */
  answer: z.ZodType<ListedVersion[]>;
  order: VersionOrder<V>;
  /** A version's page; the version is already encoded for a path. */
  page(name: string, version: string): string;
}

/** Declares the plugin of one registry. */
export function packagesPlugin<V>(definition: RegistryDefinition<V>): PackagesPlugin {
  return { role: "packages", type: definition.type, create: (context) => registry(definition, registryFetch(context)) };
}

function registry<V>({ url, answer: schema, order, page }: RegistryDefinition<V>, request: RegistryFetch): PackageRegistry {
  return {
    async latestVersions({ name, includePrereleases, count }) {
      const answer = await getJson(request, url(name));
      if (answer.kind === "not-found") return { found: false, reason: "package-not-found" };
      const listed = answer.kind === "json" ? schema.safeParse(answer.body) : undefined;
      if (!listed?.success) return { found: false, reason: "unreadable-answer" };
      const available = listed.data.flatMap((entry) => {
        const parsed = entry.withdrawn ? null : order.parse(entry.version);
        return parsed === null ? [] : [{ ...entry, parsed }];
      });
      if (available.length === 0) return { found: false, reason: "no-versions" };
      const wanted = includePrereleases ? available : available.filter(({ parsed }) => !order.isPrerelease(parsed));
      if (wanted.length === 0) return { found: false, reason: "no-stable-version" };
      const versions = wanted
        .sort((left, right) => order.compare(right.parsed, left.parsed))
        .slice(0, count)
        .map(({ version, published }): PackageVersion => ({ version, url: page(name, encodeURIComponent(version)), ...publishDate(published) }));
      return { found: true, versions };
    },
    async publishedAt({ name, version }) {
      const answer = await getJson(request, url(name));
      if (answer.kind !== "json") return null;
      const listed = schema.safeParse(answer.body);
      const entry = listed.success ? listed.data.find((candidate) => candidate.version === version) : undefined;
      return entry === undefined ? null : publishDate(entry.published).publishedAt ?? null;
    },
  };
}

/** The dates the registries write. */
export const timestamp = z.iso.datetime({ offset: true });

/** The publish date as the registry wrote it, or nothing when it is absent or not a date. */
function publishDate(published: unknown): { publishedAt?: string } {
  const date = timestamp.safeParse(published);
  return date.success ? { publishedAt: date.data } : {};
}
