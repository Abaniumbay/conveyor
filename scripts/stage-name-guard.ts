#!/usr/bin/env bun
// Stage names belong to the user's configuration (AGENTS.md, rules that protect correctness): code under src/ never decides
// anything by a stage's id. This finds the ordinary ways of doing that: a comparison of a stage id with a packaged stage name,
// a `case` on one, a list of them tested against a stage id, and a constant or default holding one under a stage-like name.
// It is a simple check for a new hard-coded name, not a proof: a contrived spelling gets past it.
//
//   bun run scripts/stage-name-guard.ts            prints the violations in src/ and exits 1 when there are any

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

export interface StageNameViolation {
  /** Repository-relative path of the module. */
  file: string;
  line: number;
  /** The stage name that is hard-coded. */
  name: string;
  how: string;
}

/** Where a stage name may appear: code that reads stored history, migrations, and the legacy configuration import. */
const EXEMPT = [/^src\/db\//, /^src\/config\/migrate\.ts$/, /^src\/config\/migrate-stages\.ts$/, /^src\/config\/legacy\//];

/** The stage ids of the packaged stage list: the names a new hard-coded decision would most likely use. */
export async function packagedStageNames(root: string): Promise<string[]> {
  const stages = parse(await readFile(path.join(root, "examples/config/stages.yaml"), "utf8")) as Array<{ id: string }>;
  return stages.map((stage) => stage.id);
}

/** The source with comments blanked (same length, same lines), strings kept. */
function withoutComments(source: string): string {
  let out = "";
  for (let i = 0; i < source.length;) {
    const char = source[i]!;
    const next = source[i + 1];
    if (char === '"' || char === "'" || char === "`") {
      let j = i + 1;
      while (j < source.length && source[j] !== char) j += source[j] === "\\" ? 2 : 1;
      out += source.slice(i, j + 1);
      i = j + 1;
    } else if (char === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") { out += " "; i += 1; }
    } else if (char === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stagey = (text: string) => /stage/i.test(text);
/** An operand that is a stage id whatever the literal it meets: `stageId`, `stage_id`, `stage.id`. */
const stageId = (text: string) => /(?:^|[^\w$])(?:stageId|stage_id)\)*$|\bstage\??\.id\)*$/.test(text);
/** What `typeof stage.id === "string"` compares with: a type, not a stage. */
const TYPES = new Set(["string", "number", "boolean", "object", "undefined", "function", "symbol", "bigint"]);
const customName = (operand: string, value: string | undefined) => (value !== undefined && stageId(operand) && !TYPES.has(value) ? value : undefined);
const OPERAND = String.raw`([\w$.?!\[\]()]+)`;
const ANY_LITERAL = String.raw`(?:"([^"\n]*)"|'([^'\n]*)')`;

/** What one pass looks at: the module, its code without comments, and the stage names that count everywhere. */
interface Scan {
  file: string;
  code: string;
  names: readonly string[];
  literal: string;
  add: (index: number, matched: string | undefined, how: string) => void;
  named: (match: RegExpMatchArray, from?: number) => string | undefined;
}

/** `stageId === "review"`, `"review" !== stage.id`; a literal that is not a packaged name only when the operand is a stage id for certain. */
function comparisons({ code, add, named }: Scan): void {
  for (const match of code.matchAll(new RegExp(`${OPERAND}\\s*[!=]==?\\s*${ANY_LITERAL}`, "g"))) {
    if (stagey(match[1]!)) add(match.index!, named(match, 2) ?? customName(match[1]!, match[2] ?? match[3]), "compares a stage with it");
  }
  for (const match of code.matchAll(new RegExp(`${ANY_LITERAL}\\s*[!=]==?\\s*${OPERAND}`, "g"))) {
    if (stagey(match[3]!)) add(match.index!, named(match, 1) ?? customName(match[3]!, match[1] ?? match[2]), "compares it with a stage");
  }
}

/** `switch (stage) { case "review": }` */
function cases({ code, literal, add, named }: Scan): void {
  for (const match of code.matchAll(new RegExp(`case\\s+${literal}\\s*:`, "g"))) {
    const switches = [...code.slice(0, match.index).matchAll(/switch\s*\(([^)]*)\)/g)];
    if (stagey(switches.at(-1)?.[1] ?? "")) add(match.index!, named(match, 1), "is a case of a switch on a stage");
  }
}

/** `["deploy", "verify"].includes(stageId)`, and a list of nothing but stage names. */
function lists({ code, names, add }: Scan): void {
  for (const match of code.matchAll(/\[([^\][]*)\]/g)) {
    const entries = [...match[1]!.matchAll(/"([^"\n]*)"|'([^'\n]*)'/g)].map((entry) => entry[1] ?? entry[2]!);
    const hits = entries.filter((entry) => names.includes(entry));
    if (hits.length === 0) continue;
    const after = code.slice(match.index! + match[0].length).match(/^\s*\.(?:includes|indexOf|has|some|find)\(([^)]*)\)/);
    if ((after && stagey(after[1]!)) || (entries.length > 1 && hits.length === entries.length)) add(match.index!, hits[0], "is in a list of stage names");
  }
}

/** A constant under a stage-like name, `const REVIEW_STAGE = "review"`, `reviewStage = "review"`, `stage: "review"`. */
function stageConstants({ code, literal, add, named }: Scan): void {
  for (const match of code.matchAll(new RegExp(String.raw`([\w$]*(?:[sS]tage|STAGE)[\w$]*)\s*(?::\s*[\w<>\[\]| ]+?)?\s*[=:]\s*${literal}`, "g"))) {
    // The name of a role is not the name of a stage: `type StageRole = "review" | ...` declares what a stage may be for.
    if (!/\btype\s+$/.test(code.slice(0, match.index))) add(match.index!, named(match, 2), `is held by ${match[1]}`);
  }
}

/** `const X = "review"` where X is compared with a stage elsewhere. */
function comparedConstants({ code, literal, add, named }: Scan): void {
  for (const match of code.matchAll(new RegExp(String.raw`(?:const|let|var)\s+([\w$]+)\s*(?::\s*[\w<>\[\]| ]+?)?\s*=\s*${literal}`, "g"))) {
    const variable = escape(match[1]!);
    const compared = new RegExp(`${OPERAND}\\s*[!=]==?\\s*${variable}\\b|\\b${variable}\\s*[!=]==?\\s*${OPERAND}`, "g");
    if ([...code.matchAll(compared)].some((use) => stagey(use[1] ?? use[2] ?? ""))) add(match.index!, named(match, 2), `is held by ${match[1]}, which is compared with a stage`);
  }
}

/** The hard-coded stage names `source` (the module `file`) decides by; none for the places that may name stages. */
export function stageNameViolations(file: string, source: string, names: readonly string[]): StageNameViolation[] {
  if (EXEMPT.some((pattern) => pattern.test(file))) return [];
  const code = withoutComments(source);
  const name = names.map(escape).join("|");
  const found: StageNameViolation[] = [];
  const scan: Scan = {
    file, code, names, literal: `(?:"(${name})"|'(${name})')`,
    add: (index, matched, how) => { if (matched !== undefined) found.push({ file, line: code.slice(0, index).split("\n").length, name: matched, how }); },
    named: (match, from = 1) => match.slice(from).find((value) => value !== undefined && names.includes(value)),
  };
  for (const pass of [comparisons, cases, lists, stageConstants, comparedConstants]) pass(scan);
  return found.filter((violation, index) => found.findIndex((other) => other.line === violation.line && other.name === violation.name) === index);
}

export function describeViolation(violation: StageNameViolation): string {
  return `${violation.file}:${violation.line}: the stage name "${violation.name}" ${violation.how}. Stage names belong to the user's configuration: derive the behaviour from the stage's tasks and settings (src/config/stage-roles.ts).`;
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  }));
  return nested.flat();
}

/** Every violation in the modules under `<root>/src`. */
export async function findStageNameViolations(root: string): Promise<StageNameViolation[]> {
  const names = await packagedStageNames(root);
  const files = await sourceFiles(path.join(root, "src"));
  const results = await Promise.all(files.map(async (file) => stageNameViolations(path.relative(root, file).split(path.sep).join("/"), await readFile(file, "utf8"), names)));
  return results.flat().sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

if (import.meta.main) {
  const violations = await findStageNameViolations(path.join(import.meta.dir, ".."));
  for (const violation of violations) console.error(describeViolation(violation));
  process.exit(violations.length > 0 ? 1 : 0);
}
