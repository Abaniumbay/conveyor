#!/usr/bin/env bun
// Architecture boundaries (#667): provider, harness and storage implementations stay behind ports.
// Scans every module under src/ and reports each import or call that crosses a boundary. Known
// violations are listed in scripts/architecture-allowlist.json, which may only shrink.
//
//   bun run scripts/architecture-boundaries.ts            prints every current violation as JSON (the allowlist is ignored)
//   bun run scripts/architecture-boundaries.ts --check    prints each violation not in the allowlist as `path:line: message`
//                                                         and exits non-zero when there is one (the quality gate's `lines` format)

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface Violation {
  rule: BoundaryRule;
  /** Repository-relative path of the module that crosses the boundary. */
  file: string;
  /** What it reaches: a repository-relative module path, `bun:sqlite`, `.sqlite()` or the call that starts a process. */
  target: string;
  /** Line (1-based) of the first import, export or call that causes it. */
  line: number;
}

export type BoundaryRule = "implementation-import" | "plugin-import" | "sqlite-access" | "process-start";

export const RULES: Record<BoundaryRule, string> = {
  "implementation-import": "Only the composition root and the implementation itself may import a provider or harness implementation; everything else goes through a port (src/codehost/types.ts, src/app/ci-provider.ts, src/harness/types.ts, src/source/types.ts, src/core/plugins.ts).",
  "plugin-import": "A plugin may not import another plugin; shared provider code lives in that provider's own folder.",
  "sqlite-access": "Only src/db may use SQLite directly; everything else goes through a store method.",
  "process-start": "A task, a runner or a harness plugin may not start a process: a script step or an agent run is a job of the execution backend (src/execution/types.ts).",
};

/** Provider and harness implementations (every plugin is one): reached only through ports. */
const IMPLEMENTATIONS = [
  /^src\/plugins\/[^/]+\//,
];

/** The composition root builds implementations and hands their ports to the core. */
const COMPOSITION_ROOTS = new Set(["src/cli/commands/serve.ts", "src/cli/plugins.ts", "src/plugins/index.ts"]);

/** Modules whose work runs as a job of the execution backend: tasks, runners and the harness plugins. */
const STARTS_JOBS = /^src\/(?:tasks|runner|harness|plugins\/(?!github\/|dashboard\/)[^/]+)\//;

const SOURCE = /\.(ts|tsx)$/;

function isImplementation(file: string): boolean {
  return IMPLEMENTATIONS.some((pattern) => pattern.test(file));
}

/** The plugin a module belongs to (`src/plugins/<name>/…`), or null. */
function pluginOf(file: string): string | null {
  return /^src\/plugins\/([^/]+)\//.exec(file)?.[1] ?? null;
}

/** Blanks comments but keeps every newline, so a position in the result is on the same line as in the source. */
function blankComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

const lineAt = (text: string, index: number): number => text.slice(0, index).split("\n").length;

/** Every module specifier a source file imports or re-exports, including type-only and dynamic imports, with the line its statement starts on, in source order. */
export function importOccurrences(source: string): Array<{ specifier: string; line: number }> {
  const code = blankComments(source);
  const found: Array<{ specifier: string; index: number }> = [];
  for (const pattern of [/\b(?:import|export)\b[^;"'`]*?\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g]) {
    for (const match of code.matchAll(pattern)) found.push({ specifier: match[1]!, index: match.index });
  }
  return found.sort((a, b) => a.index - b.index).map(({ specifier, index }) => ({ specifier, line: lineAt(code, index) }));
}

/** Every module specifier a source file imports or re-exports, including type-only and dynamic imports. */
export function importSpecifiers(source: string): string[] {
  return importOccurrences(source).map(({ specifier }) => specifier);
}

/** Resolves a relative specifier to a repository-relative module path; bare specifiers stay as written. */
function resolve(file: string, specifier: string, files: ReadonlySet<string>): string {
  if (!specifier.startsWith(".")) return specifier;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier)).replace(/\.js$/, "");
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    if (files.has(candidate)) return candidate;
  }
  return base;
}

/** The boundary violations of one module, given the set of all module paths. */
export function violationsOf(file: string, source: string, files: ReadonlySet<string>): Violation[] {
  const violations: Violation[] = [];
  const plugin = pluginOf(file);
  for (const { specifier, line } of importOccurrences(source)) {
    const target = resolve(file, specifier, files);
    if (target === "bun:sqlite" && !file.startsWith("src/db/")) {
      violations.push({ rule: "sqlite-access", file, target, line });
    }
    if (isImplementation(target) && !isImplementation(file) && !COMPOSITION_ROOTS.has(file)) {
      violations.push({ rule: "implementation-import", file, target, line });
    }
    const targetPlugin = pluginOf(target);
    if (plugin && targetPlugin && targetPlugin !== plugin) {
      violations.push({ rule: "plugin-import", file, target, line });
    }
  }
  const sqliteCall = /\.sqlite\(\)/.exec(source);
  if (!file.startsWith("src/db/") && sqliteCall) {
    violations.push({ rule: "sqlite-access", file, target: ".sqlite()", line: lineAt(source, sqliteCall.index) });
  }
  if (STARTS_JOBS.test(file)) {
    for (const match of source.matchAll(/\bBun\.spawn(?:Sync)?\b|\bnode:child_process\b/g)) violations.push({ rule: "process-start", file, target: match[0], line: lineAt(source, match.index) });
  }
  return dedupe(violations);
}

function dedupe(violations: Violation[]): Violation[] {
  const seen = new Set<string>();
  return violations.filter((violation) => {
    const key = violationKey(violation);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function violationKey(violation: Violation): string {
  return `${violation.rule} ${violation.file} -> ${violation.target}`;
}

async function listSources(root: string, directory = "src"): Promise<string[]> {
  const entries = await readdir(path.join(root, directory), { withFileTypes: true });
  const files = await Promise.all(entries.map(async (entry) => {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) return listSources(root, relative);
    return SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts") ? [relative] : [];
  }));
  return files.flat();
}

/** Every boundary violation under `<root>/src`, sorted. */
export async function findViolations(root: string): Promise<Violation[]> {
  const files = await listSources(root);
  const known = new Set(files);
  const all = await Promise.all(files.map(async (file) => violationsOf(file, await readFile(path.join(root, file), "utf8"), known)));
  return all.flat().sort((a, b) => violationKey(a).localeCompare(violationKey(b)));
}

/** One `path:line: message` line for the quality gate's `lines` format. */
export function formatViolation(violation: Violation): string {
  return `${violation.file}:${violation.line}: reaches ${violation.target}: ${violation.rule} (${RULES[violation.rule]})`;
}

/** The violations under `root` whose key is not in `<root>/scripts/architecture-allowlist.json`. */
export async function unlistedViolations(root: string): Promise<Violation[]> {
  const allowed = new Set<string>(JSON.parse(await readFile(path.join(root, "scripts/architecture-allowlist.json"), "utf8")));
  return (await findViolations(root)).filter((violation) => !allowed.has(violationKey(violation)));
}

if (import.meta.main) {
  const root = path.join(import.meta.dir, "..");
  if (process.argv.includes("--check")) {
    const violations = await unlistedViolations(root);
    for (const violation of violations) console.log(formatViolation(violation));
    process.exit(violations.length === 0 ? 0 : 1);
  }
  console.log(JSON.stringify(await findViolations(root), null, 2));
}
