// Helpers every host-side login refresh shares (Codex's and pi's): the token endpoint call, the atomic
// replacement of the stored record and the per-file queue that lets one refresh serve concurrent runs.

import { chmod, rename, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import path from "node:path";

const REFRESH_TIMEOUT_MS = 30_000;
const MAX_REFRESH_RESPONSE = 1_000_000;

/** POSTs `body` to an https token endpoint and returns its status and (bounded) answer. */
export function postToken(url: string, body: string, contentType: string, ca: string | Buffer | undefined): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== "https:") {
      reject(new Error("the token endpoint must use https"));
      return;
    }
    const request = https.request({
      host: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: "POST",
      agent: false,
      headers: { "Content-Type": contentType, "Content-Length": Buffer.byteLength(body) },
      ...(ca ? { ca } : {}),
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_REFRESH_RESPONSE) request.destroy(new Error("token endpoint answer too large"));
        else chunks.push(chunk);
      });
      response.once("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      response.once("error", reject);
    });
    request.setTimeout(REFRESH_TIMEOUT_MS, () => request.destroy(new Error("token refresh timed out")));
    request.once("error", reject);
    request.end(body);
  });
}

/** Replaces the record atomically: a complete temporary file in the same directory, then a rename. */
export async function replaceRecord(file: string, record: Record<string, unknown>): Promise<void> {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Refreshes in flight or queued per record, shared by every source of the same login (concurrent runs). */
const refreshQueues = new Map<string, Promise<unknown>>();

/** Runs `task` after every earlier refresh of `file`; `task` re-reads the record, so it sees their result. */
export function serialized<T>(file: string, task: () => Promise<T>): Promise<T> {
  const run = (refreshQueues.get(file) ?? Promise.resolve()).catch(() => undefined).then(task);
  const tail = run.catch(() => undefined);
  refreshQueues.set(file, tail);
  void tail.then(() => { if (refreshQueues.get(file) === tail) refreshQueues.delete(file); });
  return run;
}

