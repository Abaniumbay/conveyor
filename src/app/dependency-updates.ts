// Decides from a change's own files whether it is only a small dependency update the Operator may approve for the owner.
// Everything is read here, at the ports (the code host's files, the package registry, the checks); nothing the Operator
// wrote counts as evidence, and anything that cannot be read or understood refuses the approval.

import type { PackageRegistry } from "../registry/types";

export type DependencyLimit = "none" | "patch" | "minor";

/** One package whose version changed, with the date the registry published the new version. */
export interface DependencyUpdate {
  name: string;
  /** Null for a package the lock file newly lists (a transitive one). */
  from: string | null;
  to: string;
  publishedAt: string;
}

export type DependencyVerdict = { ok: true; updates: DependencyUpdate[]; reason: string } | { ok: false; reason: string };

export interface DependencyVerifyInput {
  /** The protected paths the change matched. */
  paths: readonly string[];
  limit: DependencyLimit;
  minAgeMs: number;
  now: number;
  /** A file at the change's base or head; null when it does not exist there. */
  read(path: string, side: "base" | "head"): Promise<string | null>;
  registry: Pick<PackageRegistry, "publishedAt">;
  /** Whether every required check is green on the head. */
  checks(): Promise<{ ok: true } | { ok: false; reason: string }>;
}

const MANIFEST_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

type Kind = "package.json" | "bun.lock" | "package-lock.json";

const kindOf = (path: string): Kind | null => {
  const name = path.split("/").at(-1);
  return name === "package.json" || name === "bun.lock" || name === "package-lock.json" ? name : null;
};

class Refusal extends Error {}

interface Version { major: number; minor: number; patch: number; prerelease: boolean }

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const RANGE = /^[\^~=\s]*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

const parseVersion = (text: string): Version | null => {
  const match = VERSION.exec(text);
  return match ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] !== undefined } : null;
};

const compare = (left: Version, right: Version): number => left.major - right.major || left.minor - right.minor || left.patch - right.patch;

/** The version a manifest range pins or starts at (`^1.3.1` is 1.3.1); null for any range that is not one plain version. */
const rangeVersion = (range: string): string | null => RANGE.exec(range.trim())?.[1] ?? null;

const parseJson = (text: string, path: string, what: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch {
    throw new Refusal(`${path} at the ${what} cannot be parsed`);
  }
};

/** A manifest without its dependency sections, as stable text: what a dependency update must leave as it was (scripts, workspaces, overrides, ...). */
const otherFields = (text: string, path: string, side: string): string => {
  const manifest = parseJson(text, path, side);
  for (const section of MANIFEST_SECTIONS) delete manifest[section];
  const canonical = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(canonical)
      : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, inner]) => [key, canonical(inner)]))
      : value;
  return JSON.stringify(canonical(manifest));
};

/** The direct dependencies of a manifest, by name, with the range of each. */
const directDependencies = (text: string, path: string, side: string): Map<string, string> => {
  const manifest = parseJson(text, path, side);
  const found = new Map<string, string>();
  for (const section of MANIFEST_SECTIONS) {
    const entries = manifest[section];
    if (entries === undefined) continue;
    if (typeof entries !== "object" || entries === null || Array.isArray(entries)) throw new Refusal(`${path} at the ${side} cannot be parsed`);
    for (const [name, range] of Object.entries(entries)) {
      if (typeof range !== "string") throw new Refusal(`${path} at the ${side} cannot be parsed`);
      found.set(name, range);
    }
  }
  return found;
};

/** The installed `name → versions` of a lock file. */
const lockedVersions = (kind: "bun.lock" | "package-lock.json", text: string, path: string, side: string): Map<string, Set<string>> => {
  const found = new Map<string, Set<string>>();
  const add = (name: string, version: string) => {
    const set = found.get(name) ?? new Set<string>();
    set.add(version);
    found.set(name, set);
  };
  if (kind === "bun.lock") {
    // bun.lock is JSON with trailing commas.
    const document = parseJson(text.replace(/,(\s*[}\]])/g, "$1"), path, side);
    const packages = document.packages;
    if (typeof packages !== "object" || packages === null || Array.isArray(packages)) throw new Refusal(`${path} at the ${side} cannot be parsed`);
    for (const entry of Object.values(packages)) {
      const id = Array.isArray(entry) ? entry[0] : undefined;
      const at = typeof id === "string" ? id.lastIndexOf("@") : -1;
      if (typeof id !== "string" || at <= 0) throw new Refusal(`${path} at the ${side} cannot be parsed`);
      const version = id.slice(at + 1);
      // A workspace, file or git package has no registry version; it cannot be judged.
      if (parseVersion(version) === null) throw new Refusal(`${path} at the ${side} lists ${id}, which is not a registry version`);
      add(id.slice(0, at), version);
    }
    return found;
  }
  const document = parseJson(text, path, side);
  const packages = document.packages;
  if (typeof packages !== "object" || packages === null || Array.isArray(packages)) throw new Refusal(`${path} at the ${side} cannot be parsed`);
  for (const [key, entry] of Object.entries(packages)) {
    if (key === "") continue;
    const version = typeof entry === "object" && entry !== null ? (entry as { version?: unknown }).version : undefined;
    const marker = key.lastIndexOf("node_modules/");
    if (marker < 0 || typeof version !== "string" || parseVersion(version) === null) throw new Refusal(`${path} at the ${side} cannot be parsed`);
    add(key.slice(marker + "node_modules/".length), version);
  }
  return found;
};

interface Change { name: string; from: string | null; to: string }

/** Every version the head has that the base did not, paired with the version it replaced. */
function lockChanges(base: Map<string, Set<string>>, head: Map<string, Set<string>>): Change[] {
  const changes: Change[] = [];
  for (const [name, versions] of head) {
    const before = base.get(name) ?? new Set<string>();
    const earlier = [...before].sort((a, b) => compare(parseVersion(a)!, parseVersion(b)!)).at(-1) ?? null;
    for (const version of versions) if (!before.has(version)) changes.push({ name, from: earlier, to: version });
  }
  return changes;
}

/** Judges one version change against the limit; throws a refusal that names the package. */
function judge(change: Change, limit: DependencyLimit): void {
  const to = parseVersion(change.to)!;
  if (to.prerelease) throw new Refusal(`${change.name} ${change.to} is a prerelease`);
  if (limit === "none") throw new Refusal(`${change.name} changes from ${change.from ?? "nothing"} to ${change.to}, and dependency updates are not enabled`);
  if (change.from === null) return;
  const from = parseVersion(change.from)!;
  if (compare(to, from) <= 0) throw new Refusal(`${change.name} goes from ${change.from} to ${change.to}, which is not an update`);
  // A 0.x minor bump counts as a minor update, like any other minor bump.
  const size = to.major !== from.major ? "major" : to.minor !== from.minor ? "minor" : "patch";
  if (size === "major") throw new Refusal(`${change.name} has a major update, ${change.from} to ${change.to}, which always waits for the owner`);
  if (size === "minor" && limit === "patch") throw new Refusal(`${change.name} has a minor update, ${change.from} to ${change.to}, above the patch limit`);
}

const days = (ms: number): string => `${(ms / 86_400_000).toFixed(1)} days`;

/** Whether the matched protected paths are only a small, old-enough dependency update with green checks. */
export async function verifyDependencyUpdate(input: DependencyVerifyInput): Promise<DependencyVerdict> {
  try {
    if (input.limit === "none") throw new Refusal("dependency updates are not enabled for the Operator");
    if (input.paths.length === 0) throw new Refusal("no protected path changed");
    const changes: Change[] = [];
    for (const path of input.paths) {
      const kind = kindOf(path);
      if (kind === null) throw new Refusal(`${path} is not a supported manifest or lock file`);
      const [base, head] = [await input.read(path, "base"), await input.read(path, "head")];
      if (head === null) throw new Refusal(`${path} is deleted at the head`);
      if (base === null) throw new Refusal(`${path} is new at the head`);
      if (kind === "package.json") {
        if (otherFields(base, path, "base") !== otherFields(head, path, "head")) throw new Refusal(`${path} changes more than its dependencies`);
        const before = directDependencies(base, path, "base");
        const after = directDependencies(head, path, "head");
        for (const [name, range] of after) {
          const earlier = before.get(name);
          if (earlier === undefined) throw new Refusal(`${name} is added as a direct dependency in ${path}`);
          if (earlier === range) continue;
          const [from, to] = [rangeVersion(earlier), rangeVersion(range)];
          if (from === null || to === null) throw new Refusal(`${name} changes its range from ${earlier} to ${range} in ${path}, which cannot be judged`);
          changes.push({ name, from, to });
        }
      } else {
        changes.push(...lockChanges(lockedVersions(kind, base, path, "base"), lockedVersions(kind, head, path, "head")));
      }
    }
    const unique = [...new Map(changes.map((change) => [`${change.name}@${change.to}`, change])).values()];
    for (const change of unique) judge(change, input.limit);
    const checks = await input.checks();
    if (!checks.ok) throw new Refusal(checks.reason);
    const updates: DependencyUpdate[] = [];
    for (const change of unique) {
      let published: string | null;
      try {
        published = await input.registry.publishedAt({ name: change.name, version: change.to });
      } catch (error) {
        throw new Refusal(`the registry could not be asked about ${change.name} ${change.to}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const time = published === null ? Number.NaN : Date.parse(published);
      if (published === null || Number.isNaN(time)) throw new Refusal(`${change.name} ${change.to} has no publish date at the registry (without a publish date it cannot be judged)`);
      const age = input.now - time;
      if (age < input.minAgeMs) throw new Refusal(`${change.name} ${change.to} was published ${days(Math.max(0, age))} ago, younger than the ${days(input.minAgeMs)} minimum`);
      updates.push({ name: change.name, from: change.from, to: change.to, publishedAt: published });
    }
    const list = updates.length === 0 ? "no version changes" : updates.map((update) => `${update.name} ${update.from ?? "(new)"} to ${update.to} (published ${update.publishedAt})`).join("; ");
    return { ok: true, updates, reason: `Verified by Conveyor from the manifests, lock files, registry and checks at the head: ${list}.` };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.message };
    throw error;
  }
}
