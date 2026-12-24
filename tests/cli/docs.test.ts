import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { renderCliDocs } from "../../scripts/generate-cli-docs";
import { runCli } from "../../src/cli/main";

describe("docs/cli.md", () => {
  test("matches the generator output", async () => {
    const actual = await readFile(path.join(import.meta.dir, "../../docs/cli.md"), "utf8");
    if (actual !== renderCliDocs()) throw new Error("docs/cli.md is out of date: run `bun run docs:cli`");
  });

  test("documents every visible command and the exit codes", () => {
    const text = renderCliDocs();
    for (const command of ["init", "doctor", "config migrate", "service install", "item retry", "item promote", "item unpromote", "questions answer", "upgrade", "rollback", "logs", "diagnostics export"]) {
      expect(text).toContain(`### \`conveyor ${command}`);
    }
    expect(text).not.toContain("check-config");
    expect(text).toContain("| 5 | The service refused the request");
  });
});

describe("promotion in the CLI", () => {
  test("AC-3.2 item promote and item unpromote are listed in the help with a summary", async () => {
    const out: string[] = [];
    const code = await runCli(["--help"], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false });
    const help = out.join("\n");
    expect(code).toBe(0);
    expect(help).toMatch(/item promote\s+promote an item so that it goes first/);
    expect(help).toMatch(/item unpromote\s+end an item's promotion/);
    const detail: string[] = [];
    await runCli(["item", "promote", "--help"], { out: (text) => detail.push(text), err: () => {}, environment: {}, interactive: false });
    expect(detail.join("\n")).toContain("conveyor item promote <item>");
    const docs = renderCliDocs();
    expect(docs).toContain("### `conveyor item promote <item>`");
    expect(docs).toContain("### `conveyor item unpromote <item>`");
  });
});

describe("docs/workers.md", () => {
  test("has a section that sets up a worker on the coordinator's machine, under its own account, without the reverse proxy", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/workers.md"), "utf8");
    const heading = /^## (A worker on the coordinator's machine)$/m.exec(text);
    expect(heading).not.toBeNull();
    const section = text.slice(heading!.index + heading![0].length).split(/^## /m)[0]!;
    for (const part of ["/home/worker1/.local/bin/conveyor worker install --account worker1", "its own account", "separate account", "conveyor worker join ws://127.0.0.1:7789/worker", "no reverse proxy", "conveyor worker doctor", "workers.listen"]) expect(section).toContain(part);
    expect(text).toContain("listen: 127.0.0.1:7789");
    // The doctor's fix points at this very section.
    expect(readFileSync(path.join(import.meta.dir, "../../src/cli/commands/doctor.ts"), "utf8")).toContain("docs/workers.md#a-worker-on-the-coordinators-machine");
  });
});

describe("docs/operations.md", () => {
  test("AC-5.1 documents the preparation for conveyor db vacuum", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");
    const heading = /^## (Compacting the database)$/m.exec(text);
    expect(heading).not.toBeNull();
    const section = text.slice(heading!.index + heading![0].length).split(/^## /m)[0]!;
    for (const part of ["`conveyor db vacuum`", "conveyor service stop --drain", "Back up", "~/.conveyor/backups/", "free", "`-wal`", "conveyor service start", "refuses", "settings.retention", "conveyor cleanup"]) expect(section).toContain(part);
    const disk = text.slice(text.indexOf("## Logs and disk use")).split(/^## Troubleshooting/m)[0]!;
    expect(disk).toContain("#compacting-the-database");
  });
});
