import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

import { stageWithRole, type RoleStage, type StageRole } from "../../src/config/stage-roles";

const examples = path.join(import.meta.dir, "../../examples/config");
const read = (file: string) => readFile(path.join(examples, file), "utf8");

async function agentsOf(role: StageRole): Promise<Array<{ id: string; tasks: string[] }>> {
  const raw = parse(await read("stages.yaml")) as Array<{ "exit-gate": RoleStage["exitGate"]; actions: Array<{ task: string; with?: { agent?: string; agents?: string[] } }> }>;
  const stages = raw.map((stage) => ({ id: "stage", ...stage, exitGate: stage["exit-gate"] }));
  const stage = stageWithRole(stages, role)!;
  const ids = stage.actions.filter((action) => action.task === "agent.run").flatMap((action) => action.with?.agents ?? (action.with?.agent ? [action.with.agent] : []));
  const agents = parse(await read("agents.yaml")) as Record<string, { tasks: string[] }>;
  return ids.map((id) => ({ id, tasks: agents[id]?.tasks ?? [] }));
}

describe("packaged grants of the note tools", () => {
  for (const [criterion, role, expected] of [
    ["AC-39.1", "planning", ["tara"]],
    ["AC-40.1", "implementation", ["kaveh", "jamshid"]],
    ["AC-41.1", "review", ["shaghayegh", "shirin"]],
  ] as const) {
    test(`${criterion} every agent the ${role} stage runs is granted both tools`, async () => {
      const agents = await agentsOf(role);
      expect(agents.map((agent) => agent.id)).toEqual([...expected]);
      for (const agent of agents) expect(agent.tasks).toEqual(expect.arrayContaining(["item.addNote", "item.listNotes"]));
    });
  }
});

const paragraphs = (text: string) => text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " "));
const paragraphWith = (text: string, needle: string) => paragraphs(text).find((p) => p.includes(needle))!;

for (const [file, read_, add_] of [
  ["test-planner.md", ["AC-42.1"], ["AC-43.1"]],
  ["kaveh.md", ["AC-44.1"], ["AC-45.1"]],
  ["reviewer.md", ["AC-46.1"], ["AC-47.1"]],
] as const) {
  describe(`packaged ${file}`, () => {
    test(`${read_[0]} says to read the notes at the start when the handover reports notes`, async () => {
      const paragraph = paragraphWith(await read(`instructions/${file}`), "`item.listNotes`");
      expect(paragraph).toBeDefined();
      for (const word of ["handover", "start", "notes"]) expect(paragraph).toContain(word);
    });

    test(`${add_[0]} asks for a note per decision or dead end before finishing, and none otherwise`, async () => {
      const paragraph = paragraphWith(await read(`instructions/${file}`), "`item.addNote`");
      expect(paragraph).toBeDefined();
      for (const phrase of ["before finishing", "decision", "dead end", "diff", "test plan", "findings", "When there is none, add none"]) expect(paragraph).toContain(phrase);
    });
  });
}

test("AC-42.1 the planner reads the notes before the step that records the plan", async () => {
  const text = await read("instructions/test-planner.md");
  expect(text.indexOf("`item.listNotes`")).toBeLessThan(text.indexOf("`item.setTestPlan`"));
});

test("AC-48.1 the reviewer checks a note against the code before relying on it", async () => {
  const text = (await read("instructions/reviewer.md")).replace(/\s+/g, " ");
  expect(text).toMatch(/check a note against the code before relying on it/);
});
