// The registries' HTTP edge: anonymous GET requests for public JSON.

import type { PluginContext } from "../../core/plugins";

/** The part of `fetch` the registries use; tests answer in its place. */
export type RegistryFetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export type JsonAnswer = { kind: "json"; body: unknown } | { kind: "not-found" } | { kind: "unreadable" };

/** crates.io refuses a client that does not name itself. */
const HEADERS = { accept: "application/json", "user-agent": "Conveyor" };
const TIMEOUT_MS = 30_000;
/** npm's answer for a package with thousands of versions is tens of megabytes; this only bounds the service's memory. */
const MAX_BYTES = 128 * 1024 * 1024;

/** The client all registries of a service share. */
export function registryFetch(context: PluginContext, create: () => RegistryFetch = () => fetch): RegistryFetch {
  return context.shared("registry-http", create);
}

/** Reads one JSON document; throws when the registry could not be asked. */
export async function getJson(request: RegistryFetch, url: string): Promise<JsonAnswer> {
  const response = await request(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return { kind: "not-found" };
    throw new Error(`the registry answered HTTP ${response.status}`);
  }
  const text = await boundedText(response);
  try {
    return { kind: "json", body: JSON.parse(text) };
  } catch {
    return { kind: "unreadable" };
  }
}

async function boundedText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop also cancels the rest of the download.
    if (size > MAX_BYTES) throw new Error(`the registry's answer is larger than ${MAX_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
