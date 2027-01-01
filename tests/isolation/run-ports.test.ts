import { describe, expect, test } from "bun:test";

import { dataProxyEndpoint, PROXY_VARIABLES, runPortPlan } from "../../src/isolation/run-ports";

const LOOPBACK = "127.0.0.1,localhost,::1";
const NOT_TO_COMMANDS = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "npm_config_proxy", "npm_config_https_proxy"];

function expectLoopbackOnly(env: Record<string, string>): void {
  expect(env.NO_PROXY).toBe(LOOPBACK);
  expect(env.no_proxy).toBe(LOOPBACK);
}

describe("the run's port plan", () => {
  test("AC-4.1: the data proxy alone gets port 3128 and commands use the same variables as the harness", () => {
    const plan = runPortPlan({ dataProxySocket: "/run/data.sock" });
    expect(plan.forwards).toEqual([{ port: 3128, socket: "/run/data.sock" }]);
    expect(plan.commandEnv).toEqual(plan.dataEnv);
    expect(plan.dataEnv.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
    expectLoopbackOnly(plan.dataEnv);
  });

  test("AC-4.1: data, control, MCP and relay forward in that order and only the harness gets the token", () => {
    const plan = runPortPlan({
      dataProxySocket: "/run/data.sock", controlProxySocket: "/run/control.sock", controlToken: "tok/1",
      mcp: { port: 4310, socket: "/run/mcp.sock" }, relay: { port: 3140, socket: "/run/relay.sock" },
    });
    expect(plan.forwards).toEqual([
      { port: 3128, socket: "/run/data.sock" }, { port: 3129, socket: "/run/control.sock" },
      { port: 4310, socket: "/run/mcp.sock" }, { port: 3140, socket: "/run/relay.sock" },
    ]);
    expect(plan.commandEnv.HTTPS_PROXY).toBe("http://conveyor:tok%2F1@127.0.0.1:3129");
    expect(plan.commandEnv.https_proxy).toBe("http://conveyor:tok%2F1@127.0.0.1:3129");
    for (const name of NOT_TO_COMMANDS) expect(plan.commandEnv[name]).toBe("");
    expect(JSON.stringify(plan.dataEnv)).not.toContain("conveyor:");
    expect(JSON.stringify(plan.dataEnv)).not.toContain("tok");
    expectLoopbackOnly(plan.commandEnv);
    expectLoopbackOnly(plan.dataEnv);
  });

  test("AC-4.1: a port that is taken by the MCP or relay route is stepped over by two, never duplicated", () => {
    const plan = runPortPlan({
      dataProxySocket: "/run/data.sock", controlProxySocket: "/run/control.sock", controlToken: "t",
      mcp: { port: 3128, socket: "/run/mcp.sock" }, relay: { port: 3129, socket: "/run/relay.sock" },
    });
    const ports = plan.forwards.map((forward) => forward.port);
    expect(ports).toEqual([3130, 3131, 3128, 3129]);
    expect(new Set(ports).size).toBe(ports.length);
  });

  test("AC-4.1: a control-plane proxy without a token is refused", () => {
    expect(() => runPortPlan({ dataProxySocket: "/run/data.sock", controlProxySocket: "/run/control.sock" })).toThrow("a control-plane proxy requires a token");
  });

  test("AC-4.1: every proxy variable is set and a script's data endpoint is the plan's first port", () => {
    const { dataEnv } = runPortPlan({ dataProxySocket: "/run/data.sock" });
    for (const name of PROXY_VARIABLES) expect(dataEnv[name]).toBeDefined();
    expect(dataProxyEndpoint()).toEqual({ port: 3128, env: dataEnv });
  });
});
