export const PROXY_VARIABLES = [
  "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY",
  "https_proxy", "http_proxy", "all_proxy", "no_proxy",
  "npm_config_https_proxy", "npm_config_proxy",
] as const;

/** What the run's port plan needs: the host sockets of the run network and the optional routes. */
export interface RunPortOptions {
  /** Unix socket of the data-plane (command) egress proxy. */
  dataProxySocket: string;
  /** Unix socket of the token-authenticated control-plane proxy; the harness itself uses it. */
  controlProxySocket?: string;
  /** Required with `controlProxySocket`. */
  controlToken?: string;
  /** Forward this exact loopback port to the service's MCP-only Unix socket. */
  mcp?: { port: number; socket: string };
  /** Forward this exact loopback port to the host credential relay's Unix socket. */
  relay?: { port: number; socket: string };
}

/** Loopback never goes through the egress proxy: it stays inside the run's network namespace. */
const LOOPBACK_NO_PROXY = "127.0.0.1,localhost,::1";

function proxyEnvironment(proxy: string): Record<string, string> {
  const noProxy = LOOPBACK_NO_PROXY;
  return {
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy,
    https_proxy: proxy, http_proxy: proxy, all_proxy: proxy,
    npm_config_https_proxy: proxy, npm_config_proxy: proxy,
    NO_PROXY: noProxy, no_proxy: noProxy,
  };
}

/** The first free port from `preferred`, stepping by two, and reserves it in `taken`. */
function nextFreePort(taken: Set<number>, preferred: number): number {
  let port = preferred;
  while (taken.has(port)) port += 2;
  taken.add(port);
  return port;
}

/**
 * The data-plane proxy's loopback port in a script's run network and the proxy variables that name it:
 * the values every launch of a script gives it.
 */
export function dataProxyEndpoint(): { port: number; env: Record<string, string> } {
  const port = nextFreePort(new Set(), 3128);
  return { port, env: proxyEnvironment(`http://127.0.0.1:${port}`) };
}

/**
 * The loopback ports of a run's network namespace and the host sockets they reach, with the proxy variables
 * for the harness's own process (`commandEnv`: the control-plane proxy when there is one) and for the commands it
 * runs (`dataEnv`). The container launch routes exactly these ports.
 */
export function runPortPlan(options: RunPortOptions): {
  forwards: { port: number; socket: string }[];
  dataEnv: Record<string, string>;
  commandEnv: Record<string, string>;
} {
  const taken = new Set<number>([...(options.mcp ? [options.mcp.port] : []), ...(options.relay ? [options.relay.port] : [])]);
  const freePort = (preferred: number): number => nextFreePort(taken, preferred);
  const dataPort = freePort(3128);
  const forwards = [{ port: dataPort, socket: options.dataProxySocket }];
  const dataEnv = proxyEnvironment(`http://127.0.0.1:${dataPort}`);
  let commandEnv = dataEnv;
  if (options.controlProxySocket) {
    if (!options.controlToken) throw new Error("a control-plane proxy requires a token");
    const controlPort = freePort(3129);
    forwards.push({ port: controlPort, socket: options.controlProxySocket });
    const credentials = `conveyor:${encodeURIComponent(options.controlToken)}`;
    const control = `http://${credentials}@127.0.0.1:${controlPort}`;
    commandEnv = {
      ...proxyEnvironment(control),
      HTTP_PROXY: "", http_proxy: "", ALL_PROXY: "", all_proxy: "",
      npm_config_proxy: "", npm_config_https_proxy: "",
    };
  }
  if (options.mcp) forwards.push({ port: options.mcp.port, socket: options.mcp.socket });
  if (options.relay) forwards.push(options.relay);
  return { forwards, dataEnv, commandEnv };
}
