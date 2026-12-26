// What a repository says its working environment needs: commands with a version range, hosts it must reach,
// services that must become ready, and a minimum of memory. The check in `src/environment/` reads these.

import { z } from "zod";

import { memorySchema } from "./resources";
import { serviceNameSchema } from "./service-settings";

export interface Version {
  major: number;
  minor: number;
  patch: number;
}

/** The first `1.2.3`, `1.2` or `1` in a command's output. */
export function parseVersion(text: string): Version | null {
  const found = /(?<![\d.])(\d+)(?:\.(\d+))?(?:\.(\d+))?(?![\d])/.exec(text);
  if (!found) return null;
  return { major: Number(found[1]), minor: Number(found[2] ?? 0), patch: Number(found[3] ?? 0) };
}

const compare = (left: Version, right: Version): number => left.major - right.major || left.minor - right.minor || left.patch - right.patch;

type Comparator = (version: Version) => boolean;

/** One comparator such as `>=1.2.3`, `<2`, `=1.0.0`, `^1.2` or `~1.2.3`; null when it is not one. */
function comparator(text: string): Comparator | null {
  const found = /^(>=|<=|>|<|=|\^|~)?(\d+(?:\.\d+){0,2})$/.exec(text);
  if (!found) return null;
  const bound = parseVersion(found[2]!);
  if (!bound) return null;
  const parts = found[2]!.split(".").length;
  switch (found[1]) {
    case ">=": return (version) => compare(version, bound) >= 0;
    case ">": return (version) => compare(version, bound) > 0;
    case "<=": return (version) => compare(version, bound) <= 0;
    case "<": return (version) => compare(version, bound) < 0;
    case "^": {
      // Compatible: the left-most non-zero part stays.
      const upper: Version = bound.major > 0 || parts === 1 ? { major: bound.major + 1, minor: 0, patch: 0 } : bound.minor > 0 || parts === 2 ? { major: 0, minor: bound.minor + 1, patch: 0 } : { major: 0, minor: 0, patch: bound.patch + 1 };
      return (version) => compare(version, bound) >= 0 && compare(version, upper) < 0;
    }
    case "~": {
      const upper: Version = parts === 1 ? { major: bound.major + 1, minor: 0, patch: 0 } : { major: bound.major, minor: bound.minor + 1, patch: 0 };
      return (version) => compare(version, bound) >= 0 && compare(version, upper) < 0;
    }
    default: {
      if (parts === 3) return (version) => compare(version, bound) === 0;
      const upper: Version = parts === 1 ? { major: bound.major + 1, minor: 0, patch: 0 } : { major: bound.major, minor: bound.minor + 1, patch: 0 };
      return (version) => compare(version, bound) >= 0 && compare(version, upper) < 0;
    }
  }
}

/** A range: `any`, or comparators separated by spaces that must all hold. Null when it is not one. */
export function parseRange(text: string): ((version: Version) => boolean) | null {
  const trimmed = text.trim();
  if (trimmed === "any") return () => true;
  const parts = trimmed.split(/\s+/).filter((part) => part !== "");
  if (parts.length === 0) return null;
  const all: Comparator[] = [];
  for (const part of parts) {
    const one = comparator(part);
    if (!one) return null;
    all.push(one);
  }
  return (version) => all.every((one) => one(version));
}

const rangeSchema = z.string().min(1).max(100).refine((value) => parseRange(value) !== null, "must be `any` or version comparators such as `>=3.4`, `>=1.0.0 <2.0.0`, `^1.2` or `~1.2.3`");

/** A host a repository's runs must reach: a name, without scheme or path. */
const hostSchema = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/, "must be a host name, without scheme or path");

export const requirementsSchema = z
  .object({
    /** Command name to the version range it must satisfy. */
    commands: z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,99}$/, "must be a plain command name"), rangeSchema).default({}),
    hosts: z.array(hostSchema).max(100).default([]),
    /** Names of the repository's `services` that must become ready. */
    services: z.array(serviceNameSchema).default([]),
    /** The least memory the worker must have in total. */
    memory: memorySchema.optional(),
  })
  .strict();
export type Requirements = z.output<typeof requirementsSchema>;
