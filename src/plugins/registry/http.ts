// The registries' HTTP edge: GET requests for public JSON, without credentials of Conveyor's own.

import type { PluginContext } from "../../core/plugins";

/** The part of `fetch` the registries use; tests answer in its place. */
export type RegistryFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export type JsonAnswer = { kind: "json"; body: unknown } | { kind: "not-found" } | { kind: "unreadable" };

/** crates.io refuses a client that does not name itself. */
const USER_AGENT = { "user-agent": "Conveyor" };
const TIMEOUT_MS = 30_000;
/** npm's answer for a package with thousands of versions is tens of megabytes; this only bounds the service's memory. */
const MAX_BYTES = 128 * 1024 * 1024;

/** The client all registries of a service share. */
export function registryFetch(context: PluginContext, create: () => RegistryFetch = () => fetch): RegistryFetch {
  return context.shared("registry-http", create);
}

/** Reads one JSON document; throws when the registry could not be asked. */
export async function getJson(request: RegistryFetch, url: string): Promise<JsonAnswer> {
  const document = await getDocument(request, url, { headers: { accept: "application/json" }, notFound: [404], maxBytes: MAX_BYTES });
  if (!document) return { kind: "not-found" };
  try {
    return { kind: "json", body: JSON.parse(document.bytes.toString("utf8")) };
  } catch {
    return { kind: "unreadable" };
  }
}

/** Reads a document as served; null for a status that means there is none. Throws when the registry could not be asked. */
export async function getDocument(
  request: RegistryFetch, url: string, options: { headers: Record<string, string>; notFound: readonly number[]; maxBytes: number },
): Promise<{ bytes: Buffer; headers: Headers } | null> {
  const response = await request(url, { headers: { ...USER_AGENT, ...options.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    if (options.notFound.includes(response.status)) return null;
    throw new Error(`the registry answered HTTP ${response.status}`);
  }
  return { bytes: await boundedBytes(response, options.maxBytes), headers: response.headers };
}

async function boundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop also cancels the rest of the download.
    if (size > maxBytes) throw new Error(`the registry's answer is larger than ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
