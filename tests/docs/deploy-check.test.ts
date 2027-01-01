import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

import { createTaskRegistry } from "../../src/tasks/catalogue";

const ROOT = path.join(import.meta.dir, "../..");
const read = (file: string) => readFile(path.join(ROOT, file), "utf8");

/** The fenced YAML blocks of a document that hold a stage entry of the deploy check. */
function examples(markdown: string): Array<{ with: Record<string, unknown> }> {
  const blocks = [...markdown.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1]!).filter((block) => block.includes("deploy.deployed"));
  return blocks.flatMap((block) => {
    const stages = parse(block) as Array<{ "exit-gate"?: Array<{ task: string; with: Record<string, unknown> }> }>;
    return (Array.isArray(stages) ? stages : []).flatMap((stage) => (stage["exit-gate"] ?? []).filter((entry) => entry.task === "deploy.deployed"));
  });
}

describe("the deploy check documentation", () => {
  test("the deploy check is documented", async () => {
    const [configuration, spec, tasks] = await Promise.all([read("docs/configuration.md"), read("SPEC.md"), read("docs/tasks.md")]);
    for (const doc of [configuration, spec, tasks]) expect(doc).toContain("deploy.deployed");
    const text = configuration.replace(/\s+/g, " ");
    for (const part of ["`workflow`", "`status`", "`reruns`", "later deploy", "no `sandbox: false`", "with no script"]) {
      expect(text).toContain(part);
    }

    const found = examples(configuration);
    expect(found.map((entry) => Object.keys(entry.with).filter((key) => key !== "reruns"))).toEqual([["workflow"], ["status"]]);
    expect(found[0]!.with.workflow).toBe("cd.yml");
    expect(found[1]!.with.status).toBe("deploy/production");
    const schema = createTaskRegistry().require("deploy.deployed").config!;
    for (const entry of found) expect(schema.safeParse(entry.with).success).toBe(true);
  });
});
