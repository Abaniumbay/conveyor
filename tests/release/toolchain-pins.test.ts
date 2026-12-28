import { expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(import.meta.dir, "../..");
const read = (file: string) => readFile(path.join(root, file), "utf8");

const gte = (a: string, b: string) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return true;
};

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

function resolutions(lock: string, name: string): string[] {
  const escaped = name.replace(/[/@]/g, "\\$&");
  const re = new RegExp(`^\\s*"(?:[^"]*/)?${escaped}": \\["${escaped}@([^"]+)"`, "gm");
  return [...lock.matchAll(re)].map((m) => m[1]!);
}

async function expectFloor(name: string, floor: string, major?: number): Promise<void> {
  const found = resolutions(await read("bun.lock"), name);
  expect(found.length, `${name} has no resolution in bun.lock`).toBeGreaterThan(0);
  for (const v of found) {
    expect(v, `${name}@${v} has an unsupported version format`).toMatch(/^\d+\.\d+\.\d+$/);
    expect(gte(v, floor), `${name}@${v} is below ${floor}`).toBe(true);
    if (major !== undefined) expect(Number(v.split(".")[0]), `${name}@${v} left major ${major}`).toBe(major);
  }
}

test("bun.lock resolves every hono at 4.13.16 or newer on major 4", async () => {
  await expectFloor("hono", "4.13.16", 4);
});

test("bun.lock resolves every @hono/node-server at 2.1.6 or newer on major 2", async () => {
  await expectFloor("@hono/node-server", "2.1.6", 2);
});

test("bun.lock resolves every body-parser at 2.4.0 or newer on major 2", async () => {
  await expectFloor("body-parser", "2.4.0", 2);
});

test("bun.lock resolves every cross-spawn at 7.1.1 or newer", async () => {
  await expectFloor("cross-spawn", "7.1.1");
});

test("bun.lock resolves every fast-uri at 3.1.9 or newer on major 3", async () => {
  await expectFloor("fast-uri", "3.1.9", 3);
});

test("bun.lock resolves every ip-address at 10.7.4 or newer", async () => {
  await expectFloor("ip-address", "10.7.4");
});

test("bun.lock resolves every qs at 6.16.1 or newer on major 6", async () => {
  await expectFloor("qs", "6.16.1", 6);
});

test("the locked @hono/node-server peer range admits the resolved hono", async () => {
  const lock = await read("bun.lock");
  const peer = lock.match(/"@hono\/node-server": \["@hono\/node-server@[^"]+", "", \{ "peerDependencies": \{ "hono": "([^"]+)" \}/);
  expect(peer, "@hono/node-server hono peer range missing from bun.lock").not.toBeNull();
  const honoVersions = resolutions(lock, "hono");
  expect(honoVersions.length).toBeGreaterThan(0);
  const alternatives = peer![1]!.split("||").map((a) => a.trim());
  for (const v of honoVersions) {
    const m = Number(v.split(".")[0]);
    expect(m, `hono@${v} must stay on 4.x`).toBe(4);
    const admitted = alternatives.some((alt) => alt.match(/^\^(\d+)(?:\.|$)/)?.[1] === String(m));
    expect(admitted, `peer range "${peer![1]}" does not admit hono@${v}`).toBe(true);
  }
});

test("the Tests and typecheck job installs only with a frozen lockfile", async () => {
  const wf = parse(await read(".github/workflows/check.yml")) as {
    jobs: Record<string, { name?: string; steps: Array<{ run?: string }> }>;
  };
  const job = Object.values(wf.jobs).find((j) => j.name === "Tests and typecheck");
  expect(job).toBeDefined();
  const commands = job!.steps
    .flatMap((s) => (s.run ?? "").split(/\n|&&|\|\||;/))
    .map((c) => c.trim())
    .filter((c) => /\bbun install\b/.test(c));
  expect(commands).toContain("bun install --frozen-lockfile");
  for (const c of commands) expect(c, `install without frozen lockfile: ${c}`).toContain("--frozen-lockfile");
});

test("the committed bun.lock installs unchanged under --frozen-lockfile", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lock-"));
  try {
    for (const f of ["package.json", "bun.lock", "bunfig.toml"]) {
      await copyFile(path.join(root, f), path.join(dir, f));
    }
    const before = await readFile(path.join(dir, "bun.lock"), "utf8");
    const p = Bun.spawnSync(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = p.stderr.toString();
    if (p.exitCode !== 0 && /ConnectionRefused|ConnectionClosed|FailedToOpenSocket|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|Unable to connect|network is unreachable/i.test(stderr)) {
      console.warn(`SKIPPED: npm registry unreachable, frozen install not verified: ${stderr.slice(0, 300)}`);
      return;
    }
    expect(p.exitCode, stderr).toBe(0);
    expect(await readFile(path.join(dir, "bun.lock"), "utf8")).toBe(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 180000);
