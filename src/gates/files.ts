// Where gate files live and which of them a gate may name. `conveyor config check` and the gate
// runtime both resolve a `<file>#<function>` here, so one containment rule decides what is inside the
// scripts folder: a path is checked as written and again with every symbolic link resolved.

import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

import { GATE_REFERENCE } from "../config/schema";
import { builtinDigest } from "../config/builtin";

/** The folders gate files are read from: the operator's `<home>/scripts/`, then the packaged gates the home materialises. */
export function gateRoots(home: string): string[] {
  return [path.join(home, "scripts"), path.join(home, "state/builtin", builtinDigest(), "scripts")];
}

export interface GateReference {
  file: string;
  fn: string;
}

export function parseGateReference(reference: string): GateReference | null {
  const match = GATE_REFERENCE.exec(reference);
  return match ? { file: match[1]!, fn: match[2]! } : null;
}

export type GateFile = { ok: true; file: string; root: string } | { ok: false; error: string };

const EXTENSIONS = new Set([".js", ".ts"]);

const inside = (parent: string, child: string): boolean => child === parent || child.startsWith(`${parent}${path.sep}`);

/** The file a gate names, canonical, inside one of the roots; the reason it cannot be used otherwise. */
export function resolveGateFile(roots: readonly string[], file: string): GateFile {
  if (!EXTENSIONS.has(path.extname(file))) return { ok: false, error: `gate file ${file} must be a .js or .ts file` };
  const outside = { ok: false, error: `gate file ${file} is outside the scripts folder` } as const;
  if (path.isAbsolute(file)) return outside;
  for (const root of roots) {
    const candidate = path.resolve(root, file);
    if (!inside(path.resolve(root), candidate)) return outside;
    if (!existsSync(candidate)) continue;
    if (!existsSync(root)) continue;
    if (!inside(realpathSync(root), realpathSync(candidate))) return outside;
    return { ok: true, file: realpathSync(candidate), root: realpathSync(root) };
  }
  return { ok: false, error: `no such gate file: ${file} (looked in ${roots.join(", ")})` };
}

/** The names a gate file exports, read without running it; null when it cannot be read. */
export async function exportedNames(file: string): Promise<string[] | null> {
  try {
    const transpiler = new Bun.Transpiler({ loader: path.extname(file) === ".ts" ? "ts" : "js" });
    return transpiler.scan(await Bun.file(file).text()).exports;
  } catch {
    return null;
  }
}
