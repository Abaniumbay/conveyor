import { describe, expect, test } from "bun:test";

import { RETRY_PROBLEM_MS } from "../../src/environment/schedule";
import { resolveRoute } from "../../src/engine/stage-routing";
import type { EnvironmentProbe, ExecutionBackend } from "../../src/execution/types";
import { localBackend } from "../../src/execution/local";
import { renderTestPlanSection, upsertManagedSection, parseManagedSections, type TestPlanNeeds } from "../../src/source/managed-sections";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask } from "../../src/tasks/contract";
import type { PreflightAnswer } from "../../src/worker/job-protocol";
import { load } from "../config/run-access-fixture";

const answer = (over: Partial<PreflightAnswer> = {}): PreflightAnswer => ({
  imageId: "sha256:aaa", image: { ok: true }, sandbox: { ok: true }, servicesFailed: [], git: true, commands: {}, hosts: {}, harness: null, ...over,
});

async function config() {
  const loaded = await load({
    root: { agentImage: { reference: "example.com/agent:1" } },
    repositories: { repo: { stages: ["planning", "implementation"], extra: { agentEgress: { httpsHosts: [] } } } },
    agents: { planner: { settings: { httpsHosts: ["other.example"] } }, worker: { settings: { httpsHosts: ["pub.dev"] } } },
    stagesOf: { repo: { planning: {}, implementation: {} } },
  });
  // The first action of each stage runs one agent: planning the planner, implementation the worker.
  type Stage = { actions: Array<{ with: unknown }>; exitGate: unknown };
  const [planning, implementation] = loaded.pipelines!.repo!.stages as unknown as Stage[];
  planning!.actions[0]!.with = { agent: "planner" };
  implementation!.actions[0]!.with = { agent: "worker" };
  implementation!.exitGate = [{ task: "workspace.pushed" }];
  return loaded;
}

function backend(respond: (probe: EnvironmentProbe) => PreflightAnswer, workers = ["w1"]) {
  const probed: EnvironmentProbe[] = [];
  const execution: ExecutionBackend = {
    ...localBackend,
    probeWorkers: () => workers.map((id) => ({ id, name: id, memory: { total: 8 * 1024 ** 3 } })),
    probe: async (probe) => { probed.push(probe); return respond(probe); },
  };
  return { execution, probed };
}

const bodyWith = (needs?: TestPlanNeeds) => upsertManagedSection("Body", "test-plan", renderTestPlanSection({
  criteriaDigest: "d", cases: [], constraints: { mustNotTouch: [], reuse: [], redLines: [] }, ...(needs ? { needs } : {}),
}), parseManagedSections("Body").revision);

async function check(body: string, execution: ExecutionBackend | undefined) {
  const registry = createTaskRegistry();
  const deps = { config: await config(), repository: { id: "repo" }, issueId: "i1", store: { getIssue: () => ({ body }) }, execution };
  return runTask(registry.require("item.needsAvailable"), { config: {}, context: {}, deps, instance: { id: "needs", stage: "planning", idempotencyKey: "k", resumed: false } } as never);
}

const needs: TestPlanNeeds = { commands: [{ command: "dart", cases: ["AC-1.1", "AC-2.1"] }, { command: "git", cases: ["AC-1.1"] }], hosts: [{ host: "pub.dev", cases: ["AC-2.1"] }] };

describe("item.needsAvailable", () => {
  test("AC-2.1 passes when every needed command and host is available, probing the implementation agents' environment", async () => {
    const { execution, probed } = backend((probe) => answer({ commands: { dart: { found: true, version: "3" } }, hosts: { "pub.dev": probe.spec.httpsHosts?.includes("pub.dev") ?? false } }));
    const result = await check(bodyWith({ commands: [needs.commands[0]!], hosts: needs.hosts }), execution);
    expect(result.status).toBe("pass");
    expect(probed).toHaveLength(1);
    expect(probed[0]).toMatchObject({ environment: "agent", spec: { commands: ["dart"], hosts: ["pub.dev"], image: { reference: "example.com/agent:1" }, httpsHosts: ["pub.dev"] } });
    expect(probed[0]!.harness).toBe(probed[0]!.spec.harness);
  });

  test("AC-2.3 a plan without needs starts no probe", async () => {
    const { execution, probed } = backend(() => answer());
    expect((await check(bodyWith(), execution)).status).toBe("pass");
    expect((await check("No plan", execution)).status).toBe("pass");
    expect((await check(bodyWith({ commands: [], hosts: [] }), undefined)).status).toBe("pass");
    expect(probed).toHaveLength(0);
  });

  test("AC-3.1 stops naming each missing need, its cases and the setting", async () => {
    const { execution } = backend(() => answer({ commands: { dart: { found: false }, git: { found: true, version: "2" } }, hosts: { "pub.dev": false } }));
    const result = await check(bodyWith(needs), execution);
    expect(result).toMatchObject({ status: "fail", route: { stop: "blocked" } });
    const message = (result as { message: string }).message;
    for (const text of ["dart", "AC-1.1, AC-2.1", "settings.agentImage", "pub.dev", "AC-2.1", "settings.httpsHosts"]) expect(message).toContain(text);
    expect(message).not.toContain("git");
    expect(message.match(/command dart/g)).toHaveLength(1);
    expect(resolveRoute((result as { route?: never }).route, null, "exit-gate")).toEqual({ stop: "blocked" });
  });

  test("AC-4.1 waits when no worker can run the check and passes when one can", async () => {
    const plan = bodyWith({ commands: [needs.commands[0]!], hosts: [] });
    for (const execution of [backend(() => answer(), []).execution, { ...localBackend } as ExecutionBackend]) {
      const waiting = await check(plan, execution);
      expect(waiting).toMatchObject({ status: "pending", unlimited: true, after: RETRY_PROBLEM_MS, message: expect.stringContaining("no worker") });
      expect((waiting as { message: string }).message).not.toContain("missing");
    }
    expect((await check(plan, backend(() => answer({ commands: { dart: { found: true, version: "3" } } })).execution)).status).toBe("pass");
  });
});
