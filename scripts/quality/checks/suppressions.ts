// The `suppressions` check: a change may not add a lint, type or coverage suppression marker, and may
// not widen what coverage ignores or what the type-check skips. Markers are built at run time so that
// no committed line of this repository carries one.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { QualityCheck, Violation } from "../contract";

const MARKERS: { kind: string; text: string }[] = [
  { kind: "lint", text: ["es", "lint-disable"].join("") },
  { kind: "lint", text: ["#", " noqa"].join("") },
  { kind: "lint", text: ["#pragma", " warning", " disable"].join("") },
  { kind: "lint", text: ["//", " ignore:"].join("") },
  { kind: "type", text: ["@ts-", "ignore"].join("") },
  { kind: "type", text: ["@ts-", "expect-error"].join("") },
  { kind: "type", text: ["#", " type:", " ignore"].join("") },
  { kind: "coverage", text: ["#", " pragma:", " no", " cover"].join("") },
  { kind: "coverage", text: ["istanbul", " ignore"].join("") },
  { kind: "coverage", text: ["c8", " ignore"].join("") },
];

const BUNFIG = "bunfig.toml";
const TSCONFIG = "tsconfig.json";
const COVERAGE_SCRIPT = "scripts/check-changed-coverage.ts";
const IGNORE_KEY = /^\s*(coveragePathIgnorePatterns|coverageSkipTestFiles)\b\s*=\s*(.*)$/;

function git(root: string, args: string[]): string | undefined {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

function show(root: string, revision: string, file: string): string | undefined {
  return git(root, ["show", `${revision}:${file}`]);
}

interface IgnoreEntry {
  key: string;
  item: string;
  line: number;
}

/** The coverage ignore settings of a bunfig.toml: one entry per pattern, or per scalar value other than false. */
function ignoreEntries(text: string | undefined): IgnoreEntry[] {
  const entries: IgnoreEntry[] = [];
  let open: string | undefined;
  (text ?? "").split("\n").forEach((raw, index) => {
    const line = index + 1;
    let key = open;
    let rest = raw;
    if (key === undefined) {
      const match = IGNORE_KEY.exec(raw);
      if (!match) return;
      key = match[1] as string;
      rest = (match[2] ?? "").trim();
    }
    const strings = [...rest.matchAll(/"([^"]*)"|'([^']*)'/g)].map((match) => match[1] ?? match[2] ?? "");
    if (strings.length > 0) strings.forEach((item) => entries.push({ key: key as string, item, line }));
    else if (rest !== "" && !rest.startsWith("[") && !rest.startsWith("]") && !rest.startsWith("#") && rest !== "false") {
      entries.push({ key, item: rest, line });
    }
    if (open === undefined && rest.startsWith("[") && !rest.includes("]")) open = key;
    else if (open !== undefined && rest.includes("]")) open = undefined;
  });
  return entries;
}

function bunfigViolations(root: string, mergeBase: string): Violation[] {
  const before = new Set(ignoreEntries(show(root, mergeBase, BUNFIG)).map((entry) => `${entry.key}\0${entry.item}`));
  return ignoreEntries(show(root, "HEAD", BUNFIG))
    .filter((entry) => !before.has(`${entry.key}\0${entry.item}`))
    .map((entry) => ({ file: BUNFIG, line: entry.line, message: `Added ${entry.key} entry ${entry.item} to ${BUNFIG}, which widens the coverage ignore.` }));
}

type Filter = (file: string) => boolean;

async function loadFilter(source: string, directory: string, name: string): Promise<Filter | undefined> {
  const file = path.join(directory, `${name}.ts`);
  await writeFile(file, `${source}\nexport { isProductionFile as probe };\n`);
  try {
    const loaded = (await import(pathToFileURL(file).href)) as { probe?: Filter };
    return typeof loaded.probe === "function" ? loaded.probe : undefined;
  } catch {
    return undefined;
  }
}

function probePaths(root: string, base: string): string[] {
  const paths = new Set<string>();
  for (const revision of [base, "HEAD"]) {
    for (const file of git(root, ["ls-tree", "-r", "--name-only", revision])?.split("\n") ?? []) if (file) paths.add(file);
  }
  const directories = ["", "src/", "src/db/", "src/core/", "src/web/", "src/web/app/", "lib/", "scripts/", "tests/", "test/", "src/a/b/"];
  const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".py", ".json"];
  for (const directory of directories) for (const extension of extensions) paths.add(`${directory}x${extension}`);
  return [...paths];
}

async function productionFilterViolations(root: string, mergeBase: string): Promise<Violation[]> {
  const before = show(root, mergeBase, COVERAGE_SCRIPT);
  const after = show(root, "HEAD", COVERAGE_SCRIPT);
  if (before === undefined || after === undefined || before === after) return [];
  const directory = await mkdtemp(path.join(tmpdir(), "quality-suppressions-"));
  try {
    const previous = await loadFilter(before, directory, "before");
    if (previous === undefined) return [];
    const current = await loadFilter(after, directory, "after");
    if (current === undefined) {
      return [{ file: COVERAGE_SCRIPT, message: "The production-file filter can no longer be evaluated, so it may exclude files it counted before." }];
    }
    const lost = probePaths(root, mergeBase).find((file) => previous(file) && !current(file));
    return lost === undefined ? [] : [{ file: COVERAGE_SCRIPT, message: `The production-file filter now excludes files it counted before (for example ${lost}).` }];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Parses JSON that may carry comments and trailing commas, as tsc accepts. */
function parseJsonc(text: string): unknown {
  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text.charAt(end) !== '"') end += text.charAt(end) === "\\" ? 2 : 1;
      output += text.slice(index, end + 1);
      index = end;
    } else if (text.startsWith("//", index)) {
      while (index < text.length && text.charAt(index) !== "\n") index += 1;
      output += "\n";
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      index = end === -1 ? text.length : end + 1;
    } else output += char;
  }
  return JSON.parse(output.replace(/,(\s*[\]}])/g, "$1"));
}

function stringList(config: unknown, key: string): string[] | undefined {
  if (typeof config !== "object" || config === null) return undefined;
  const value = (config as Record<string, unknown>)[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
}

function readConfig(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return parseJsonc(text);
  } catch {
    return undefined;
  }
}

function tsconfigViolations(root: string, mergeBase: string): Violation[] {
  const before = readConfig(show(root, mergeBase, TSCONFIG));
  const afterText = show(root, "HEAD", TSCONFIG);
  const after = readConfig(afterText);
  if (before === undefined || afterText === undefined) return [];
  if (after === undefined) return [{ file: TSCONFIG, message: `${TSCONFIG} can no longer be read, so type-checking may cover fewer files.` }];
  const violations: Violation[] = [];
  const oldInclude = stringList(before, "include") ?? [];
  const newInclude = stringList(after, "include");
  if (newInclude !== undefined) {
    const matchers = newInclude.map((pattern) => new Bun.Glob(pattern));
    for (const entry of oldInclude) {
      if (!newInclude.includes(entry) && !matchers.some((glob) => glob.match(entry))) {
        violations.push({ file: TSCONFIG, message: `Type-checking now covers fewer files: include entry "${entry}" was removed or narrowed.` });
      }
    }
  }
  const oldExclude = stringList(before, "exclude") ?? [];
  for (const entry of stringList(after, "exclude") ?? []) {
    if (!oldExclude.includes(entry)) violations.push({ file: TSCONFIG, message: `Type-checking now covers fewer files: exclude entry "${entry}" was added.` });
  }
  return violations;
}

const check: QualityCheck = async ({ root, base, changedLines }) => {
  const violations: Violation[] = [];
  for (const { file, line, text } of changedLines) {
    for (const marker of MARKERS) {
      if (text.includes(marker.text)) violations.push({ file, line, message: `Added ${marker.kind} suppression "${marker.text}".` });
    }
  }
  const mergeBase = git(root, ["merge-base", base, "HEAD"])?.trim() || base;
  violations.push(...bunfigViolations(root, mergeBase), ...await productionFilterViolations(root, mergeBase), ...tsconfigViolations(root, mergeBase));
  return {
    id: "suppressions",
    title: "Suppressions and widened excludes",
    status: violations.length === 0 ? "pass" : "fail",
    summary: violations.length === 0
      ? "No suppression marker added and no coverage or type-check exclude widened."
      : `${violations.length} added suppression${violations.length === 1 ? "" : "s"} or widened exclude${violations.length === 1 ? "" : "s"}.`,
    violations,
  };
};

export default check;
