import { describe, expect, test } from "bun:test";

import { verifyDependencyUpdate, type DependencyLimit } from "../../src/app/dependency-updates";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const manifest = (dependencies: Record<string, string>, extra: Record<string, unknown> = {}, section = "dependencies") =>
  JSON.stringify({ name: "app", ...extra, [section]: dependencies });
/** A bun.lock as Bun writes it: JSON with trailing commas. */
const bunLock = (packages: Record<string, string>) =>
  `{\n  "lockfileVersion": 1,\n  "packages": {\n${Object.entries(packages).map(([name, version]) => `    "${name}": ["${name}@${version}", "", {}, "sha512-x"],\n`).join("")}  },\n}\n`;
const npmLock = (packages: Record<string, string>) =>
  JSON.stringify({ lockfileVersion: 3, packages: { "": { name: "app" }, ...Object.fromEntries(Object.entries(packages).map(([name, version]) => [`node_modules/${name}`, { version }])) } });

type Files = Record<string, { base?: string; head?: string }>;

async function verify(files: Files, options: { limit?: DependencyLimit; published?: Record<string, string | null | Error>; checks?: { ok: true } | { ok: false; reason: string }; paths?: string[]; minAgeMs?: number; now?: number } = {}) {
  const lookups: string[] = [];
  const result = await verifyDependencyUpdate({
    paths: options.paths ?? Object.keys(files), limit: options.limit ?? "minor", minAgeMs: options.minAgeMs ?? 3 * DAY, now: options.now ?? NOW,
    read: async (path, side) => files[path]?.[side] ?? null,
    registry: { publishedAt: async ({ name, version }) => {
      lookups.push(`${name}@${version}`);
      const key = `${name}@${version}`;
      const answer = options.published !== undefined && key in options.published ? options.published[key]! : ago(5 * DAY);
      if (answer instanceof Error) throw answer;
      return answer;
    } },
    checks: async () => options.checks ?? { ok: true },
  });
  return { ...result, lookups };
}

const patch = (): Files => ({
  "package.json": { base: manifest({ "left-pad": "^1.3.0" }), head: manifest({ "left-pad": "^1.3.1" }) },
  "bun.lock": { base: bunLock({ "left-pad": "1.3.0", transitive: "2.0.0" }), head: bunLock({ "left-pad": "1.3.1", transitive: "2.0.1" }) },
});

describe("verifyDependencyUpdate", () => {
  test("approves an in-limit, old-enough update read from the manifest and the lock files", async () => {
    for (const limit of ["patch", "minor"] as const) {
      const verdict = await verify(patch(), { limit });
      expect(verdict.ok).toBe(true);
      if (!verdict.ok) continue;
      expect(verdict.updates.map((update) => [update.name, update.from, update.to])).toEqual([["left-pad", "1.3.0", "1.3.1"], ["transitive", "2.0.0", "2.0.1"]]);
      expect(verdict.updates[0]!.publishedAt).toBe(ago(5 * DAY));
      expect(verdict.reason).toContain("left-pad 1.3.0 to 1.3.1");
    }
    const lock = await verify({
      "package.json": patch()["package.json"]!,
      "package-lock.json": { base: npmLock({ "left-pad": "1.3.0" }), head: npmLock({ "left-pad": "1.3.1" }) },
    });
    expect(lock.ok).toBe(true);
  });

  test("enforces the limit per setting, counting a 0.x minor bump as minor", async () => {
    const bump = (from: string, to: string): Files => ({ "bun.lock": { base: bunLock({ lib: from }), head: bunLock({ lib: to }) } });
    const outcomes = async (limit: DependencyLimit) => Promise.all([["1.3.0", "1.3.1"], ["1.3.1", "1.4.0"], ["1.9.0", "2.0.0"], ["0.3.1", "0.4.0"]].map(async ([from, to]) => (await verify(bump(from!, to!), { limit })).ok));
    expect(await outcomes("none")).toEqual([false, false, false, false]);
    expect(await outcomes("patch")).toEqual([true, false, false, false]);
    expect(await outcomes("minor")).toEqual([true, true, false, true]);
    const major = await verify(bump("1.9.0", "2.0.0"), { limit: "minor" });
    expect(major).toMatchObject({ ok: false });
    expect(major.ok === false && major.reason).toContain("lib has a major update");
    const downgrade = await verify(bump("1.3.1", "1.3.0"));
    expect(downgrade.ok).toBe(false);
    expect((await verify(bump("1.3.0", "1.3.1-beta.1"))).ok).toBe(false);
  });

  test("refuses an added direct dependency in any section, but not a removal or a transitive lock entry", async () => {
    for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      const verdict = await verify({ "package.json": { base: manifest({ a: "^1.0.0" }, {}, section), head: manifest({ a: "^1.0.0", "new-lib": "^1.0.0" }, {}, section) } });
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.reason).toMatch(/new-lib is added/);
    }
    expect((await verify({ "package.json": { base: manifest({ a: "^1.0.0", b: "^1.0.0" }), head: manifest({ a: "^1.0.0" }) } })).ok).toBe(true);
    const transitive = await verify({ "bun.lock": { base: bunLock({ a: "1.0.0" }), head: bunLock({ a: "1.0.0", deep: "3.1.0" }) } });
    expect(transitive.ok).toBe(true);
    expect(transitive.ok && transitive.updates).toEqual([{ name: "deep", from: null, to: "3.1.0", publishedAt: ago(5 * DAY) }]);
  });

  test("refuses a manifest that changes anything besides dependencies", async () => {
    const verdict = await verify({ "package.json": { base: manifest({ a: "^1.0.0" }, { scripts: { test: "x" } }), head: manifest({ a: "^1.0.1" }, { scripts: { test: "x", postinstall: "curl example.com" } }) } });
    expect(verdict.ok === false && verdict.reason).toContain("changes more than its dependencies");
  });

  test("takes the age from the registry: younger, exactly old enough, undated and unreachable", async () => {
    const one = (published: string | null | Error) => verify(patch(), { published: { "left-pad@1.3.1": published } });
    const young = await one(ago(3 * DAY - 60_000));
    expect(young.ok === false && young.reason).toMatch(/left-pad 1\.3\.1 was published 3\.0 days ago, younger than the 3\.0 days/);
    expect((await one(ago(3 * DAY))).ok).toBe(true);
    const undated = await one(null);
    expect(undated.ok === false && undated.reason).toContain("without a publish date");
    const unreachable = await one(new Error("registry down"));
    expect(unreachable.ok === false && unreachable.reason).toContain("registry down");
    expect((await one("not a date")).ok).toBe(false);
  });

  test("refuses unsupported, unparseable, new and deleted files even beside a clean update", async () => {
    const clean = patch();
    const refusal = async (extra: Files, name: string) => {
      const verdict = await verify({ ...clean, ...extra });
      expect(verdict.ok).toBe(false);
      expect(verdict.ok === false && verdict.reason).toContain(name);
    };
    await refusal({ ".github/workflows/ci.yml": { base: "a", head: "b" } }, ".github/workflows/ci.yml is not a supported");
    await refusal({ "yarn.lock": { base: "a", head: "b" } }, "yarn.lock is not a supported");
    await refusal({ "package.json": { base: manifest({ a: "1.0.0" }), head: "{ not json" } }, "package.json at the head cannot be parsed");
    await refusal({ "bun.lock": { base: bunLock({ a: "1.0.0" }), head: "garbage" } }, "bun.lock at the head cannot be parsed");
    await refusal({ "packages/x/package.json": { head: manifest({ a: "1.0.0" }) } }, "is new at the head");
    await refusal({ "packages/y/package.json": { base: manifest({ a: "1.0.0" }) } }, "is deleted at the head");
    await refusal({ "packages/z/package.json": { base: manifest({ a: "workspace:*" }), head: manifest({ a: "workspace:^" }) } }, "cannot be judged");
  });

  test("refuses unless every required check is green, naming the check", async () => {
    const red = await verify(patch(), { checks: { ok: false, reason: "required check build failed on the head" } });
    expect(red).toMatchObject({ ok: false, reason: "required check build failed on the head" });
    expect(red.lookups).toEqual([]);
    expect((await verify(patch(), { checks: { ok: true } })).ok).toBe(true);
  });

  test("approves nothing when the limit is none", async () => {
    expect(await verify(patch(), { limit: "none" })).toMatchObject({ ok: false });
  });
});
