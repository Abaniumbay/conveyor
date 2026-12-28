import { expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");
const read = (file: string) => readFile(path.join(root, file), "utf8");

type Step = { uses?: string; with?: Record<string, unknown> };

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

async function allSteps(): Promise<Step[]> {
  const steps: Step[] = [];
  for (const file of await walk(path.join(root, ".github"))) {
    if (!/\.ya?ml$/.test(file)) continue;
    const doc = parse(await readFile(file, "utf8")) as {
      jobs?: Record<string, { steps?: Step[] }>;
      runs?: { steps?: Step[] };
    };
    for (const job of Object.values(doc.jobs ?? {})) steps.push(...(job.steps ?? []));
    steps.push(...(doc.runs?.steps ?? []));
  }
  return steps;
}

const withUses = async (prefix: string) => (await allSteps()).filter((s) => s.uses?.startsWith(prefix));

test("every setup-bun step pins bun-version 1.5.0", async () => {
  const steps = await withUses("oven-sh/setup-bun");
  expect(steps.length).toBeGreaterThanOrEqual(7);
  for (const step of steps) expect(step.with?.["bun-version"]).toBe("1.5.0");
});

test("no stale Bun 1.4.2 pin remains under .github", async () => {
  for (const file of await walk(path.join(root, ".github"))) {
    expect(await readFile(file, "utf8"), file).not.toContain("1.4.2");
  }
});

test("every setup-python step pins the string 3.15", async () => {
  const steps = await withUses("actions/setup-python");
  expect(steps.length).toBeGreaterThanOrEqual(2);
  for (const step of steps) expect(step.with?.["python-version"]).toBe("3.15");
});

test("package.json pins playwright exactly", async () => {
  const pkg = JSON.parse(await read("package.json"));
  expect(pkg.devDependencies.playwright).toBe("1.66.1");
});

test("bun.lock resolves playwright and playwright-core to 1.66.1", async () => {
  const lock = await read("bun.lock");
  expect(lock).toContain('"playwright": "1.66.1"');
  expect(lock).toContain('"playwright": ["playwright@1.66.1"');
  expect(lock).toContain('"playwright-core": ["playwright-core@1.66.1"');
  expect(lock).toContain('"playwright-core": "1.66.1"');
  expect([...lock.matchAll(/playwright(?:-core)?@(\d[^"]*)"/g)].every((m) => m[1] === "1.66.1")).toBe(true);
});

test("quality/requirements.txt pins lizard 1.26.2", async () => {
  const lines = (await read("quality/requirements.txt"))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  expect(lines.filter((l) => l.startsWith("lizard"))).toEqual(["lizard==1.26.2"]);
});

test("quality limits are unchanged", async () => {
  expect(JSON.parse(await read("quality/limits.json"))).toEqual({
    version: 1,
    cyclomaticComplexity: 15,
    functionLines: 80,
    parameters: 6,
    changedLineCoverage: 80,
  });
});

test("bun.lock agrees with package.json and resolves at or above each floor", async () => {
  const pkg = JSON.parse(await read("package.json")) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const lock = await read("bun.lock");
  const workspace = lock.slice(lock.indexOf('"workspaces"'), lock.indexOf('"packages"'));
  const ver = (s: string) => s.split(".").map(Number);
  const gte = (a: string, b: string) => {
    const x = ver(a);
    const y = ver(b);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
    return true;
  };
  for (const deps of [pkg.dependencies, pkg.devDependencies]) {
    for (const [name, spec] of Object.entries(deps)) {
      expect(workspace, name).toContain(`"${name}": "${spec}"`);
      const escaped = name.replace(/[/@]/g, "\\$&");
      const m = lock.match(new RegExp(`"${escaped}": \\["${escaped}@(\\d+\\.\\d+\\.\\d+)"`));
      expect(m, `${name} missing from bun.lock`).not.toBeNull();
      expect(gte(m![1]!, spec.replace(/^[^\d]*/, "")), name).toBe(true);
    }
  }
});

test("action references are major-only and consistent", async () => {
  const refs = new Map<string, Set<string>>();
  for (const step of await allSteps()) {
    if (!step.uses || step.uses.startsWith("./")) continue;
    const m = step.uses.match(/^([^@]+)@(v\d+)$/);
    expect(m, step.uses).not.toBeNull();
    const [, action, tag] = m as string[] as [string, string, string];
    refs.set(action, (refs.get(action) ?? new Set()).add(tag));
  }
  expect(refs.size).toBeGreaterThan(0);
  for (const [name, set] of refs) expect([...set], name).toHaveLength(1);
});

test("docs name Bun 1.5, not Bun 1.4", async () => {
  expect(await read("AGENTS.md")).toContain("**Bun 1.5**");
  for (const file of ["AGENTS.md", "README.md", "CONTRIBUTING.md", ...(await walk(path.join(root, "docs"))).filter((f) => f.endsWith(".md"))]) {
    const text = await readFile(path.isAbsolute(file) ? file : path.join(root, file), "utf8");
    expect(text, file).not.toMatch(/Bun 1\.4|\) 1\.4\.|oven\/bun:1\.4/);
  }
});

const advisoryFloors: Array<[string, string, number]> = [
  ["hono", "4.13.16", 4],
  ["@hono/node-server", "2.1.6", 2],
  ["body-parser", "2.4.0", 2],
  ["cross-spawn", "7.1.1", 7],
  ["fast-uri", "3.1.9", 3],
  ["ip-address", "10.7.4", 10],
  ["qs", "6.16.1", 6],
];

function resolutions(lock: string, name: string): string[] {
  const escaped = name.replace(/[/@]/g, "\\$&");
  const re = new RegExp(`^\\s*"(?:[^"]*/)?${escaped}": \\["${escaped}@(\\d+\\.\\d+\\.\\d+)"`, "gm");
  return [...lock.matchAll(re)].map((m) => m[1]!);
}

const atLeast = (a: string, b: string) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return true;
};

for (const [name, floor, major] of advisoryFloors) {
  test(`bun.lock resolves every ${name} at ${floor} or newer on major ${major}`, async () => {
    const found = resolutions(await read("bun.lock"), name);
    expect(found.length, `${name} has no resolution in bun.lock`).toBeGreaterThan(0);
    for (const v of found) {
      expect(atLeast(v, floor), `${name}@${v} is below ${floor}`).toBe(true);
      expect(Number(v.split(".")[0]), `${name}@${v} left major ${major}`).toBe(major);
    }
  });
}

test("the Tests and typecheck job installs only with a frozen lockfile", async () => {
  const wf = parse(await read(".github/workflows/check.yml")) as {
    jobs: Record<string, { name?: string; steps: Array<{ run?: string }> }>;
  };
  const job = Object.values(wf.jobs).find((j) => j.name === "Tests and typecheck");
  expect(job).toBeDefined();
  const installs = job!.steps.map((s) => s.run ?? "").filter((r) => /\bbun install\b/.test(r));
  expect(installs).toContain("bun install --frozen-lockfile");
  for (const r of installs) expect(r).toContain("--frozen-lockfile");
});

test("the committed bun.lock installs unchanged under --frozen-lockfile", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lock-"));
  try {
    for (const f of ["package.json", "bun.lock", "bunfig.toml"]) {
      await copyFile(path.join(root, f), path.join(dir, f)).catch(() => {});
    }
    const before = await readFile(path.join(dir, "bun.lock"), "utf8");
    const p = Bun.spawnSync(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    expect(await readFile(path.join(dir, "bun.lock"), "utf8")).toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 180000);
