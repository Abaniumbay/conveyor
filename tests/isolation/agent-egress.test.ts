import { describe, expect, test } from "bun:test";

import type { ConveyorConfig } from "../../src/config/load";
import { agentEgressFor, operatorEgress } from "../../src/isolation/agent-egress";

function config(agentEgress: unknown): ConveyorConfig {
  return {
    web: { listen: "127.0.0.1:8123" },
    settings: { artifacts: "/data/artifacts" },
    repositories: { app: { agentEgress }, legacy: {} },
  } as unknown as ConveyorConfig;
}

describe("agentEgressFor", () => {
  test("repositories without an agentEgress block are not sandboxed", () => {
    expect(agentEgressFor(config({}), "legacy", {})).toBeUndefined();
    expect(agentEgressFor(config({}), "missing", {})).toBeUndefined();
  });

  test("a harness that is always sandboxed keeps the MCP route without an agentEgress block", () => {
    expect(agentEgressFor(config({}), "legacy", { sandboxed: true })).toEqual({
      httpsHosts: [],
      controlPlaneHosts: undefined,
      mcp: { port: 8123, socket: "/data/artifacts/mcp.sock" },
    });
  });

  test("AC-4.2: resolved hosts give a repository without agentEgress no host", () => {
    const policy = agentEgressFor(config({}), "legacy", { resolvedHttpsHosts: ["root.example.com"], sandboxed: true });
    expect(policy?.httpsHosts).toEqual([]);
    expect(agentEgressFor(config({}), "legacy", { resolvedHttpsHosts: ["root.example.com"] })).toBeUndefined();
  });

  test("forwards the exact web port to the MCP-only socket when loopback MCP is allowed", () => {
    expect(
      agentEgressFor(config({ allowLoopbackMcp: true, httpsHosts: ["registry.npmjs.org"] }), "app", { controlPlaneHosts: ["x.example.com"] }),
    ).toEqual({
      httpsHosts: ["registry.npmjs.org"],
      controlPlaneHosts: ["x.example.com"],
      mcp: { port: 8123, socket: "/data/artifacts/mcp.sock" },
    });
  });

  test("omits the MCP forward when loopback MCP is disallowed", () => {
    expect(agentEgressFor(config({ allowLoopbackMcp: false, httpsHosts: [] }), "app", {})?.mcp).toBeUndefined();
  });

  test("AC-5.2: a repository's agentEgress yields only hosts, control-plane hosts and the MCP route", () => {
    expect(agentEgressFor(config({ allowLoopbackMcp: false, httpsHosts: ["registry.npmjs.org"] }), "app", {})).toEqual({
      httpsHosts: ["registry.npmjs.org"],
      controlPlaneHosts: undefined,
    });
    expect(agentEgressFor(config({}), "legacy", {})).toBeUndefined();
  });

  test("a repository without agentEgress that asks for a credential relay gets the relay and empty host allowlists", () => {
    const relay = { upstream: "https://api.example.com/v1", credential: () => "secret" };
    expect(agentEgressFor(config({}), "legacy", { relay })).toEqual({ httpsHosts: [], controlPlaneHosts: undefined, relay });
    expect(agentEgressFor(config({}), "legacy", {})).toBeUndefined();
  });

  test("a repository with agentEgress carries the relay next to its hosts", () => {
    const relay = { upstream: "https://api.example.com/v1", credential: () => "secret" };
    const policy = agentEgressFor(config({ allowLoopbackMcp: false, httpsHosts: ["registry.npmjs.org"] }), "app", { relay });
    expect(policy).toMatchObject({ httpsHosts: ["registry.npmjs.org"], relay });
  });
});

describe("operatorEgress", () => {
  test("AC-10.1: an Operator run keeps the MCP route and no hosts whatever the repository's allowLoopbackMcp says", () => {
    for (const setting of [{ allowLoopbackMcp: false, httpsHosts: [] }, { allowLoopbackMcp: true, httpsHosts: [] }, undefined]) {
      const configuration = config(setting);
      expect(operatorEgress(configuration, {})).toEqual({ httpsHosts: [], mcp: { port: 8123, socket: "/data/artifacts/mcp.sock" } });
    }
    expect(agentEgressFor(config({ allowLoopbackMcp: false, httpsHosts: [] }), "app", {})?.mcp).toBeUndefined();
  });
});
