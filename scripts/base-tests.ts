#!/usr/bin/env bun
// The base-test command of a Bun repository (`settings.baseTests`, see docs/configuration.md "Base-test run").
// It reads `{ tests: [{ file, name }], report }` on stdin, installs the locked dependencies when the folder has no
// `node_modules`, runs exactly the given tests with `bun test` and writes its own JUnit report: one case per given
// test (`name`, or `classname`/`name` when the given name has a `#`), passed only when that test ran and passed.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

interface Given { file: string; name: string }
interface Found { name: string; full: string; outcome: "passed" | "failed" | "skipped" }

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const escapeXml = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);
const decodeXml = (text: string) => text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (entity, body: string) => {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  if (body in named) return named[body]!;
  const code = body[1] === "x" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
});

/** The test cases of a Bun JUnit report, each with the name Bun's `-t` filter sees: its describe names and its own name, joined by spaces. */
function readReport(xml: string): Found[] {
  const found: Found[] = [];
  const suites: string[] = [];
  for (const tag of xml.matchAll(/<(\/?)(testsuite|testcase)\b([^>]*?)(\/?)>/g)) {
    const [, closing, element, attributes, selfClosing] = tag;
    const name = /\bname\s*=\s*"([^"]*)"/.exec(attributes!)?.[1];
    if (element === "testsuite") {
      if (closing) suites.pop(); else if (!selfClosing) suites.push(decodeXml(name ?? ""));
      continue;
    }
    if (closing || name === undefined) continue;
    const body = selfClosing ? "" : xml.slice(tag.index!, xml.indexOf("</testcase>", tag.index!));
    const outcome = /<skipped\b/.test(body) ? "skipped" : /<(?:failure|error)\b/.test(body) ? "failed" : "passed";
    const own = decodeXml(name);
    found.push({ name: own, full: [...suites.slice(1), own].join(" "), outcome });
  }
  return found;
}

async function bunTest(file: string, filter: string, folder: string, label: string): Promise<Found[]> {
  const out = path.join(folder, `${label}.xml`);
  const child = Bun.spawn(["bun", "test", `./${file.replace(/^\.\//, "")}`, "-t", filter, "--reporter=junit", `--reporter-outfile=${out}`], { stdout: "inherit", stderr: "inherit" });
  await child.exited;
  return existsSync(out) ? readReport(await readFile(out, "utf8")) : [];
}

const request = JSON.parse(await Bun.stdin.text()) as { tests: Given[]; report: string };

if (!existsSync("node_modules")) {
  const install = Bun.spawn(["bun", "install", "--frozen-lockfile"], { stdout: "inherit", stderr: "inherit" });
  const code = await install.exited;
  if (code !== 0) {
    console.error(`dependency install failed: bun install --frozen-lockfile exited with ${code}`);
    process.exit(1);
  }
}

const folder = await mkdtemp(path.join(tmpdir(), "base-tests-"));
const outcomes = new Map<Given, boolean>();
try {
  const files = [...new Set(request.tests.map((test) => test.file))];
  for (const [index, file] of files.entries()) {
    const given = request.tests.filter((test) => test.file === file);
    // A filter that matches nothing lists every test of the file; a file that cannot load lists none.
    const all = await bunTest(file, "^$^", folder, `list-${index}`);
    const wanted = (test: Given) => {
      const own = test.name.includes("#") && !all.some((found) => found.name === test.name) ? test.name.slice(test.name.indexOf("#") + 1) : test.name;
      return all.filter((found) => found.name === own);
    };
    const fulls = [...new Set(given.flatMap((test) => wanted(test).map((found) => found.full)))];
    const ran = fulls.length > 0 ? await bunTest(file, `^(?:${fulls.map(escapeRegExp).join("|")})$`, folder, `run-${index}`) : [];
    for (const test of given) {
      const matches = wanted(test);
      const results = matches.map((match) => ran.filter((found) => found.full === match.full && found.name === match.name));
      outcomes.set(test, matches.length > 0 && results.every((list) => list.length > 0 && list.every((found) => found.outcome === "passed")));
    }
  }
} finally {
  await rm(folder, { recursive: true, force: true });
}

const cases = request.tests.map((test) => {
  const hash = test.name.indexOf("#");
  const attributes = hash >= 0 ? `classname="${escapeXml(test.name.slice(0, hash))}" name="${escapeXml(test.name.slice(hash + 1))}"` : `name="${escapeXml(test.name)}"`;
  const failure = outcomes.get(test) ? "" : `<failure message="${escapeXml(`${test.name} did not pass in ${test.file}`)}"/>`;
  return `    <testcase ${attributes} file="${escapeXml(test.file)}">${failure}</testcase>`;
});
const failures = request.tests.filter((test) => !outcomes.get(test)).length;
await mkdir(path.dirname(request.report), { recursive: true });
await writeFile(request.report, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n  <testsuite name="base-tests" tests="${cases.length}" failures="${failures}">\n${cases.join("\n")}\n  </testsuite>\n</testsuites>\n`);
