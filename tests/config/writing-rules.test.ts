import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

import { prompt } from "../../src/tasks/agent-support";

const CONFIG = path.join(import.meta.dir, "../../examples/config");
const SOURCE = path.join(CONFIG, "instructions/writing-rules.md");

/** The composed prompt of every packaged agent, as `agent.run` builds it. */
async function packagedPrompts(): Promise<Record<string, string>> {
  const agents = parse(await readFile(path.join(CONFIG, "agents.yaml"), "utf8"), { maxAliasCount: -1 }) as Record<string, { instructions: string }>;
  const prompts: Record<string, string> = {};
  for (const [id, agent] of Object.entries(agents)) {
    const instructions = await readFile(path.resolve(CONFIG, agent.instructions), "utf8");
    prompts[id] = prompt({}, instructions, { progressReporting: true });
  }
  return prompts;
}

describe("the shared writing rules", () => {
  test("every packaged agent prompt contains the shared writing rules", async () => {
    const rules = (await readFile(SOURCE, "utf8")).trim();
    for (const part of [
      "State the result first, then what the reader has to do.",
      "Put one idea in each sentence.",
      "Name a finding, a criterion or a commit in words, and put its id in a link.",
      "Do not attach extra clauses with dashes or parentheses.",
      "Do not use emoji.",
      "Do not paste log output. Say what failed and where to read the log.",
      "Keep a progress message under 80 words.",
    ]) expect(rules).toContain(part);
    const agents = parse(await readFile(path.join(CONFIG, "agents.yaml"), "utf8"), { maxAliasCount: -1 }) as Record<string, unknown>;
    const prompts = await packagedPrompts();
    expect(Object.keys(prompts).sort()).toEqual(Object.keys(agents).sort());
    expect(Object.keys(prompts).length).toBeGreaterThan(0);
    for (const [id, text] of Object.entries(prompts)) {
      expect({ id, has: text.includes(rules) }).toEqual({ id, has: true });
    }
  });

  test("no packaged prompt line contradicts the writing rules", async () => {
    for (const [id, text] of Object.entries(await packagedPrompts())) {
      expect({ id, emoji: /\p{Extended_Pictographic}/u.test(text) }).toEqual({ id, emoji: false });
      expect(text).not.toContain("Include the blocking finding IDs in your summary");
      expect(text).not.toContain("finding ids, criterion numbers (`AC-3`), commit hashes and task names");
      expect(text).toContain("under 80 words");
      expect(text).not.toContain("Keep reports concise");
    }
  });
});
