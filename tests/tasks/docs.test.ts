import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { renderTaskDocs } from "../../scripts/generate-task-docs";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { GITHUB_READ_LIMIT } from "../../src/tasks/github-read";
import { defineGroup, pass, TaskRegistry } from "../../src/tasks/contract";

describe("docs/tasks.md", () => {
  test("matches the generator output", async () => {
    const actual = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    if (actual !== renderTaskDocs(createTaskRegistry())) {
      throw new Error("docs/tasks.md is out of date: run `bun run scripts/generate-task-docs.ts`");
    }
  });

  test("the github.read row states the limit and the refusals, and the httpsHosts advice names the tool", async () => {
    const read = async (file: string) => (await readFile(path.join(import.meta.dir, "../..", file), "utf8")).replaceAll(/\s+/g, " ");
    const row = (await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8")).split("\n").find((line) => line.startsWith("| `github.read`"))!.replaceAll(/\s+/g, " ");
    expect(row).toContain(`${GITHUB_READ_LIMIT} bytes`);
    for (const word of ["binary", "private", "does not exist"]) expect(row).toContain(word);
    const configuration = await read("docs/configuration.md");
    const advice = configuration.slice(configuration.indexOf("`httpsHosts` is a whitelist"), configuration.indexOf("leave it out") + 200);
    expect(advice).toContain("`github.read`");
  });

  test("AC-48.1: the todo.set reference describes the optional positive-integer weight", async () => {
    const tasks = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    const section = tasks.slice(tasks.indexOf("todo.set"), tasks.indexOf("todo.update"));
    expect(section).toContain("optional weight (a positive whole number");
    expect(renderTaskDocs(createTaskRegistry())).toBe(tasks);
  });

  test("AC-42.1 and AC-43.1: the implementation instructions ask for todo weights and say the owner reads progress from them", async () => {
    const instructions = (await readFile(path.join(import.meta.dir, "../../examples/config/instructions/kaveh.md"), "utf8")).replaceAll(/\s+/g, " ");
    const section = instructions.slice(instructions.indexOf("## Todo list"), instructions.indexOf("## Navigating the code"));
    expect(section).toContain("Give each todo a `weight`: a positive whole number for its share of the work");
    expect(section).toContain("The owner reads implementation progress, the percentage on the board card, from these weights");
    expect(section).toContain("A todo without a weight counts as 1");
  });

  test("the todo tools, the implementer instructions and the handover give the same round rule", async () => {
    const read = async (file: string) => (await readFile(path.join(import.meta.dir, "../..", file), "utf8")).replaceAll(/\s+/g, " ");
    const instructions = await read("examples/config/instructions/kaveh.md");
    const section = instructions.slice(instructions.indexOf("## Todo list"), instructions.indexOf("## Navigating the code"));
    expect(section).toContain("When you return from CI or review, write a new list for this round's work only");
    expect(section).toContain("After an interruption or retry the list exists: continue the existing list");
    expect(section).not.toContain("keep the existing items");
    const descriptions = createTaskRegistry();
    const get = descriptions.require("todo.get").description;
    const set = descriptions.require("todo.set").description;
    for (const text of [get, set]) {
      expect(text).toContain("return to implementation");
      expect(text).toContain("interruption or retry");
    }
    expect(set).toContain("merge open todos");
  });

  test("the documents explain todo rounds, the earlier rounds on the Delivery tab and the limit of the gate", async () => {
    const read = async (file: string) => (await readFile(path.join(import.meta.dir, "../..", file), "utf8")).replaceAll(/\s+/g, " ");
    const [specification, dashboard, configuration, tasks, stages] = await Promise.all(["SPEC.md", "docs/dashboard.md", "docs/configuration.md", "docs/tasks.md", "examples/config/stages.yaml"].map(read));
    for (const text of [specification, dashboard, configuration, tasks]) expect(text!.toLowerCase()).toContain("todo round");
    expect(specification).toContain("each return to the implementation stage starts a new todo round");
    expect(dashboard).toContain("each closed by default");
    expect(dashboard).toContain("a new todo round starts");
    expect(configuration).toContain("with: { max: 9 }");
    expect(configuration).toContain("it counts all of them, finished and skipped ones included");
    expect(configuration).toContain("`maxOpen`, the limit's earlier name, still works");
    expect(tasks).toContain("is refused: merge open todos");
    expect(stages).toContain('gate: "todos.js#finished", with: { max: 9 }');
    expect(stages).not.toContain("maxOpen: 9");
  });

  test("the instructions tell agents to read a linked CI log before deciding a cause, and the docs describe the inputs", async () => {
    const read = async (file: string) => (await readFile(path.join(import.meta.dir, "../..", file), "utf8")).replaceAll(/\s+/g, " ");
    for (const agent of ["kaveh", "reviewer", "darya", "test-planner"]) {
      expect(await read(`examples/config/instructions/${agent}.md`)).toMatch(/linked[^.]*`ci\.getLogs`[^.]*before you (?:decide on|state|plan)|`ci\.getLogs`[^.]*before you (?:decide on|state|plan)/);
    }
    expect(await read("examples/config/instructions/omid.md")).toMatch(/linked log with `operator\.getFailureLog` before you decide on a cause/);
    const tasks = await read("docs/tasks.md");
    expect(tasks).toContain("With `job` (a URL or id of a CI job or run of the item's repository");
    expect(tasks).toContain("at the attempt the link names");
    expect(tasks).toContain("With `find` it returns the lines around that text");
    expect(tasks).toContain("a job of another repository is refused");
    const operator = await read("docs/operator-mcp.md");
    expect(operator).toContain("With `job` (the URL or id of a CI job or run of the item's repository");
    expect(operator).toContain("`find` returns the lines around a text");
    expect(operator).toContain("A job or run of another repository is refused");
  });

  test("AC-4.4 documents dependencyChainWarning and the chain warning", async () => {
    const config = (await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8")).replaceAll(/\s+/g, " ");
    expect(config).toContain("dependencyChainWarning: 3");
    expect(config).toContain("posts one warning in the item's conversation");
    expect(config).toContain("never blocks");
    const tasks = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    expect(tasks).toContain("settings.dependencyChainWarning");
    expect(tasks).toContain("dependencyChain");
  });

  test("AC-7.1: the documents describe closing advisory findings as won't fix", async () => {
    const collapse = (text: string) => text.replaceAll(/\s+/g, " ");
    const configuration = collapse(await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8"));
    const section = configuration.slice(configuration.indexOf("### Review finding priorities"), configuration.indexOf("### Legacy configuration"));
    const rows = (await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8")).split("\n").map(collapse);
    const row = (name: string) => rows.find((line) => line.startsWith(`| \`${name}\``))!;
    expect(section).toContain("won't fix");
    expect(section).toContain("Won't fix");
    expect(section).toContain("new comment");
    for (const name of ["change.advisoryProjected", "change.projectAdvisoryFindings", "change.listFindings"]) expect(row(name), name).toContain("won't fix");
    expect(row("change.comment")).toContain("won't fix");
    for (const text of [section, row("change.advisoryProjected"), row("change.projectAdvisoryFindings"), row("change.comment"), row("change.listFindings")]) {
      for (const stale of ["stays open", "stay open", "can still be fixed", "**Not fixed**"]) expect(text).not.toContain(stale);
    }
  });

  test("AC-D.1: docs freshness", async () => {
    const tasks = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    expect(tasks).toContain("A sandboxed step goes to a connected worker");
    expect(tasks).toContain("never starts on the coordinator");
    expect(tasks).toContain("`sandbox: false` runs the script directly on the service host");
    const config = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const section = config.split(/^## /m).find((part) => part.startsWith("Operator scripts\n")) ?? "";
    const text = section.replaceAll(/\s+/g, " ");
    expect(text).toContain("`with: { sandbox: false }`");
    expect(text).toContain("runs on a [worker]");
    expect(text).toContain("It never starts on the coordinator, in a container or otherwise");
    expect(text).toContain("`agentEgress`");
    expect(text).toContain("`readableFiles`");
    expect(text).toContain("`conveyor config migrate --preserve-script-host --to <dir>`");
    expect(text).toContain("`conveyor config check`");
    expect(text).toContain("explicit host execution");
    expect(text).not.toContain("implicit host execution");
    expect(text).not.toContain("every script step runs on the host");
  });

  test("documents the review thread gate and tells the implementer to answer and resolve bot threads", async () => {
    const [taskDocs, pipelineDocs, instructions] = await Promise.all([
      readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../examples/config/instructions/kaveh.md"), "utf8"),
    ]);
    expect(taskDocs).toContain("`change.reviewThreadsResolved`");
    expect(pipelineDocs).toContain("change.reviewThreadsResolved");
    expect(pipelineDocs).toContain("right before `change.merge`");
    expect(instructions).toContain("a bot");
    expect(instructions).toContain("change.reviewThreadsResolved");
    expect(instructions).toContain("answer each one with `change.resolveFinding`");
  });

  test("documents lease pushes before a change request exists", async () => {
    const [taskDocs, instructions, specification] = await Promise.all([
      readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../examples/config/instructions/kaveh.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8"),
    ]);

    for (const text of [taskDocs, instructions, specification]) {
      expect(text).toContain("workspace.fetch");
      expect(text).toContain("rebase");
    }
    expect(taskDocs).toContain("refs/remotes/origin/<branch>");
    expect(taskDocs).toContain("forceWithLease");
    expect(taskDocs).toContain("fetch the base and feature branch");
    expect(taskDocs).toContain("retaining every published change");
    expect(taskDocs).toContain("retained changes are missing");
    expect(instructions).toContain("refs/remotes/origin/<branch>");
    expect(instructions).toContain("forceWithLease");
    expect(instructions).toContain("A stale lease means the remote moved");
    expect(instructions).toContain("A missing-change refusal means reconcile or reapply");
    expect(specification).toContain("remote branch live");
    expect(specification).toContain("force-with-lease");
    expect(specification).toContain("retaining every published change");
    expect(specification).toContain("published change is missing");
  });

  test("documents implementation criterion-test evidence before CI and review", async () => {
    const [configuration, specification] = await Promise.all([
      readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8"),
    ]);

    expect(configuration).toContain("The packaged implementation gate verifies linked criterion tests after the change is ensured and before it waits for CI");
    expect(configuration).toContain("uses the gate's default retry");
    expect(configuration).toContain("same verification remains at review entry as a safety net");
    expect(configuration).toContain("`ci.junit` binds criterion-test execution evidence");
    expect(configuration).toContain("classname#name");
    expect(configuration).toContain("Implementers record each non-manual criterion's test evidence as soon as its proving test is committed");
    expect(configuration).toContain("reviewers approve each traced non-manual criterion as they review");
    expect(specification).toContain("The implementation exit gate runs `change.criterionTestsVerified` after the change is ensured and before it waits for CI");
    expect(specification).toContain("Review entry runs the source verification again as a safety net if the change moved");
    expect(specification).toContain("`change.criterionTestsPassed` runs after `ci.passed`");
    expect(configuration).toContain("{ id: baseTests, task: change.baseTestsRun }");
    expect(configuration).toContain("{ id: baseTestsFailed, task: change.baseTestsFailed }");
    expect(specification).toContain("runs the base-run act `change.baseTestsRun` after `change.ensure`");
    expect(specification).toContain("the exit gate runs `change.baseTestsFailed` after `change.criterionTestsVerified`");
    expect(specification).toContain("lists the already-satisfied criteria as skipped with their reason");
    expect(specification).toContain("passes with a result saying the base run is not configured");
    expect(specification).toContain("Reviewers approve every non-manual criterion they verified for the current head in one `change.checkCriterion` call");
  });

  test("AC-5.1: the Base-test run section shows scripts/base-tests.ts for a Bun repository", async () => {
    const configuration = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = configuration.indexOf("### Base-test run");
    const section = configuration.slice(start, configuration.indexOf("\n### ", start + 1));
    const block = /```yaml\n([\s\S]*?)```/.exec(section)?.[1] ?? "";
    expect(block).toContain("baseTests:");
    expect(block).toContain("command: ./scripts/base-tests.ts");
    expect(block).toContain("report:");
    expect(block).toContain("testFiles:");
    expect(section).toContain("Bun repository");
    expect(section).toContain("frozen lock file");
    expect(section).toContain("registry.npmjs.org");
  });

  test("explains the semantics an operator needs", () => {
    const text = renderTaskDocs(new TaskRegistry());
    for (const word of ["load", "check", "act", "tool", "pass", "pending", "fail", "instance id", "implicit", "when", "wait", "onFail", "exit gate"]) {
      expect(text.toLowerCase()).toContain(word.toLowerCase());
    }
    expect(text).toContain("No tasks are registered yet");
  });

  test("renders one table per group", () => {
    const registry = new TaskRegistry();
    registry.register(
      defineGroup("demo", [
        { name: "demo.act", kind: "act", description: "Does it", reads: ["item"], writes: ["agent"], invalidates: ["workspace"], run: () => pass() },
        { name: "demo.gate", kind: "check", description: "Checks it", reads: ["item"], writes: [], invalidates: [], run: () => pass() },
      ]),
    );
    const text = renderTaskDocs(registry);
    expect(text).toContain("### demo");
    expect(text).toContain("| `demo.act` | act | item | writes agent; invalidates workspace | Does it |");
    expect(text).toContain("| `demo.gate` | check | item | - | Checks it |");
  });
});

describe("return-to-refinement documentation", () => {
  test("the agent.run description lists the status and both refusal conditions", async () => {
    const docs = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    const row = docs.split("\n").find((line) => line.includes("`agent.run`"))!;
    expect(row).toContain("`return-to-refinement`");
    expect(row).toContain("`item.criteriaDefined`");
    expect(row).toContain("under any id");
    expect(row).toContain("refused when there is no reason or the stages have no such stage");
    expect(row).toContain("`return-to-planning`");
  });

  test("the packaged planner instructions send criterion problems to refinement", async () => {
    const { BUILTIN_FILES } = await import("../../src/config/builtin");
    const text = BUILTIN_FILES["instructions/test-planner.md"]!;
    expect(text).toContain("return-to-refinement");
    expect(text).toContain("naming the criterion and the change it needs");
    expect(text).toContain("untestable as written");
    expect(text).toContain("`[Manual]` marker");
    expect(text).toContain("bundles several behaviours");
    expect(text).toContain("contradicts another criterion");
    expect(text).not.toContain("report a blocker or ask one question");
    expect(text).toContain("do not invent cases");
    // AC-5.1: the planner records the commands and network hosts the implementation needs.
    expect(text).toContain("`needs`");
    expect(text).toMatch(/commands and network hosts it needs beyond the repository/);
    expect(text).toContain("`cases`");
    expect(text).toContain("A plan without needs stays valid");
    expect(text).toContain("## Tool failures");
    expect(text).toContain("GitHub unavailable");
    expect(text).toContain("Never edit criteria");
  });
});

describe("docs/tasks.md: reuse of a script step's result", () => {
  const section = async () => {
    const tasks = (await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8")).replaceAll(/\s+/g, " ");
    return tasks.slice(tasks.indexOf("| `script.run` |"), tasks.indexOf("| `script.succeeded` |"));
  };

  test("AC-31.1 says how to enable reuse", async () => {
    expect(await section()).toContain("`reuse: unchanged-inputs`");
  });

  test("AC-32.1 states the dependency contract, that only a success is reused and that it is opt-in", async () => {
    const text = await section();
    expect(text).toContain("depends only on the code inputs and its effective configuration");
    expect(text).toContain("Only a successful result");
    expect(text).toContain("Reuse is opt-in");
  });
});

test("AC-33.1: docs/tasks.md describes the list input and the legacy single id for both criterion tools", async () => {
  const docs = await Bun.file(path.join(import.meta.dir, "../../docs/tasks.md")).text();
  for (const tool of ["change.checkCriterion", "change.uncheckCriterion"]) {
    const row = docs.split("\n").find((line) => line.startsWith(`| \`${tool}\``))!;
    expect(row).toContain("criterionIds");
    expect(row).toContain("criterionId (legacy");
    expect(row).toContain("all-or-nothing");
  }
});
