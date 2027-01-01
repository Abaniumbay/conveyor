import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { CommandBus } from "../../src/commands/bus";
import type { CommandName } from "../../src/commands/registry";
import { Database } from "bun:sqlite";
import { applyMigrationSql, migrations } from "../../src/db/migrations";
import { eventLog } from "../../src/db/event-log";
import { operatorItemTarget } from "../../src/control/server";
import { createOperatorMcpHandler, OPERATOR_MCP_PATH } from "../../src/operator-mcp/server";
import { OPERATOR_TOOLS } from "../../src/operator-mcp/registry";
import type { OperatorFacade } from "../../src/operator-mcp/tool";
import { hashOperatorToken, newOperatorToken } from "../../src/operator-mcp/tokens";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
const stops: Array<() => void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await world?.close();
  world = null;
});

const label = (stage: string) => `conveyor:${stage}:approval-required`;
const ACTOR = { kind: "cli", id: null, name: "operator MCP client", role: "superuser" } as const;

async function setup(options: Parameters<typeof deliveryWorld>[0] = {}) {
  world = await deliveryWorld(options);
  const w = world;
  w.editLabelsOnGitHub((current) => [...current]);
  await w.service.syncRepository("conveyor");
  const control = w.service.controlSources();
  const facade: OperatorFacade = {
    store: control.store as unknown as OperatorFacade["store"],
    status: () => ({}),
    waitingReason: () => null,
    findItem: (reference) => operatorItemTarget(control, reference),
    createIssue: () => { throw new Error("unused"); },
    dispatch: (name, input) => control.commands.dispatch(name, input, ACTOR) as never,
  };
  const call = (input: unknown) => OPERATOR_TOOLS.find((tool) => tool.name === "item_require_approval")!.handler({ input, facade });
  return { w, facade, call };
}

describe("item_require_approval", () => {
  test("AC-30.1 calling the tool adds the label and keeps the others", async () => {
    const { w, call } = await setup();
    const before = w.sourceLabels();
    expect(await call({ item: "conveyor:1", stage: "review" })).toMatchObject({ stage: "review", required: true, changed: true });
    expect(w.sourceLabels()).toEqual(expect.arrayContaining([...before, label("review")]));
  });

  test("AC-31.1 calling the tool with off removes the label and keeps the others", async () => {
    const { w, call } = await setup();
    await call({ item: "conveyor:1", stage: "review" });
    const withLabel = w.sourceLabels();
    expect(await call({ item: "conveyor:1", stage: "review", off: true })).toMatchObject({ required: false, changed: true });
    expect(w.sourceLabels()).toEqual(withLabel.filter((name) => name !== label("review")));
  });

  test("AC-40.1 the tool adds the alias, not the default label", async () => {
    const { w, call } = await setup({ approvalAliases: { review: "conveyor:sign-off-review" } });
    await call({ item: "conveyor:1", stage: "review" });
    expect(w.sourceLabels()).toContain("conveyor:sign-off-review");
    expect(w.sourceLabels()).not.toContain(label("review"));
  });
});

describe("item_require_approval over the MCP endpoint", () => {
  async function connect(facade: OperatorFacade) {
    const token = newOperatorToken();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: createOperatorMcpHandler({ facade, tokenIsActive: (hash) => hash === hashOperatorToken(token) }) });
    stops.push(() => void server.stop(true));
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(OPERATOR_MCP_PATH, server.url.href), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    stops.push(() => void client.close());
    return client;
  }
  const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

  test("AC-29.1 the endpoint lists the tool with item, stage and an optional boolean off", async () => {
    const { facade } = await setup();
    const tool = (await (await connect(facade)).listTools()).tools.find((candidate) => candidate.name === "item_require_approval")!;
    expect(tool).toBeDefined();
    const schema = tool.inputSchema as { properties: Record<string, { type?: string }>; required?: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual(["item", "off", "stage"]);
    expect(schema.properties.off!.type).toBe("boolean");
    expect(schema.required!.sort()).toEqual(["item", "stage"]);
  });

  test("AC-32.1 an unconfigured stage is a tool error naming the configured stages and writes nothing", async () => {
    const { w, facade } = await setup();
    const writes = w.labelWrites.length;
    const result = await (await connect(facade)).callTool({ name: "item_require_approval", arguments: { item: "conveyor:1", stage: "nonesuch" } });
    expect(result.isError).toBe(true);
    for (const stage of Object.keys(w.config.pipelines).flatMap((name) => w.config.pipelines[name]!.stages.map((entry) => entry.id))) expect(text(result)).toContain(stage);
    expect(w.labelWrites.length).toBe(writes);
  });

  test("AC-32.2 an unknown item is a tool error and writes nothing", async () => {
    const { w, facade } = await setup();
    const writes = w.labelWrites.length;
    const result = await (await connect(facade)).callTool({ name: "item_require_approval", arguments: { item: "conveyor:999", stage: "review" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Unknown item");
    expect(w.labelWrites.length).toBe(writes);
  });
});

describe("AC-47.2 the operator MCP offers no approving tool", () => {
  test("only item_require_approval mentions approval and it dispatches only the requirement command", async () => {
    expect(OPERATOR_TOOLS.map((tool) => tool.name).filter((name) => name.includes("approv"))).toEqual(["item_require_approval"]);
    const database = new Database(":memory:");
    for (const migration of migrations) applyMigrationSql(database, migration);
    const commands = new CommandBus(eventLog(database));
    const dispatched: string[] = [];
    commands.handle("gate.setItemApproval", () => ({ changed: true }));
    const facade: OperatorFacade = {
      store: {} as OperatorFacade["store"], status: () => ({}), createIssue: () => { throw new Error("unused"); }, waitingReason: () => null,
      findItem: () => ({ issueId: "issue-1", running: false }),
      dispatch: (name: CommandName, input) => { dispatched.push(name); return commands.dispatch(name, input as never, ACTOR) as never; },
    };
    await OPERATOR_TOOLS.find((tool) => tool.name === "item_require_approval")!.handler({ input: { item: "app:1", stage: "review" }, facade });
    expect(dispatched).toEqual(["gate.setItemApproval"]);
  });
});
