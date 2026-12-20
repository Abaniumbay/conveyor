// How code travels over a worker's connection: one stream out before a job, one back after it. Each side first says in
// one line what follows, then sends the bundle.

import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { acceptResult, COMMIT_ID, CodeTransferError, packWorkspace, TRANSFER_ID, type SentCode } from "../workspace/transfer";
import type { MultiplexedStream } from "./multiplexer";
import type { WorkerRepositories } from "./repositories";

export const SEND_CODE = "code.send";
export const RETURN_CODE = "code.return";

const MAX_LINE = 1024 * 1024;
const commit = z.string().regex(COMMIT_ID);
const bytes = z.number().int().nonnegative();
const jobId = z.string().regex(TRANSFER_ID);
const failed = z.object({ error: z.string().max(2_000) }).strict();
const offerSchema = z.object({ job: jobId, repository: z.string().min(1).max(500) }).strict();
const haveSchema = z.object({ have: z.array(commit).max(1_000) }).strict();
const codeSchema = z.object({
  code: z.object({ branch: z.string(), head: commit, base: z.object({ branch: z.string(), commit }).strict(), snapshot: commit.nullable(), excludes: z.string() }).strict(),
  bytes,
}).strict();
const readySchema = z.object({ ready: z.literal(true) }).strict();
const returnedSchema = z.object({ code: z.object({ head: commit, snapshot: commit.nullable() }).strict(), bytes }).strict();

/** What the coordinator remembers of a job's code until it comes back. */
export interface CodeReceipt {
  job: string;
  workspace: string;
  branch: string;
  head: string;
  tree: string;
}

class Incoming {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #rest: Uint8Array = new Uint8Array();

  constructor(stream: MultiplexedStream) {
    this.#reader = stream.readable.getReader();
  }

  async line<T extends z.ZodType>(schema: T): Promise<z.infer<T>> {
    let end = this.#rest.indexOf(10);
    while (end < 0) {
      if (this.#rest.byteLength > MAX_LINE) throw new CodeTransferError("the other side sent too long a message");
      const { done, value } = await this.#reader.read();
      if (done) throw new CodeTransferError("the transfer ended early");
      this.#rest = new Uint8Array(Buffer.concat([this.#rest, value]));
      end = this.#rest.indexOf(10);
    }
    const text = new TextDecoder().decode(this.#rest.subarray(0, end));
    this.#rest = this.#rest.subarray(end + 1);
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      throw new CodeTransferError("the other side sent a message that is not JSON");
    }
    const failure = failed.safeParse(message);
    if (failure.success) throw new CodeTransferError(failure.data.error);
    const parsed = schema.safeParse(message);
    if (!parsed.success) throw new CodeTransferError(`the other side sent an unexpected message: ${parsed.error.issues[0]?.path.join(".") || "shape"}`);
    return parsed.data;
  }

  /** Writes exactly `size` bytes to a file; null for none. */
  async file(size: number, target: string): Promise<string | null> {
    if (size === 0) return null;
    const file = await open(target, "wx", 0o600);
    try {
      for (let left = size; left > 0;) {
        if (this.#rest.byteLength === 0) {
          const { done, value } = await this.#reader.read();
          if (done) throw new CodeTransferError("the transfer ended early");
          this.#rest = value;
        }
        const part = this.#rest.subarray(0, left);
        await file.writeFile(part);
        this.#rest = this.#rest.subarray(part.byteLength);
        left -= part.byteLength;
      }
    } finally {
      await file.close();
    }
    return target;
  }
}

const say = (stream: MultiplexedStream, message: unknown) => stream.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));

async function sendFile(stream: MultiplexedStream, file: string | null): Promise<void> {
  if (file) for await (const chunk of Bun.file(file).stream()) await stream.write(chunk);
}

async function withScratch<T>(operation: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(path.join(tmpdir(), "conveyor-transfer-"));
  try {
    return await operation(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const sizeOf = (file: string | null) => (file ? Bun.file(file).size : 0);

/** Coordinator: sends a worktree's branch and uncommitted files for a job, without what the worker already has. */
export function sendCode(stream: MultiplexedStream, input: { job: string; repository: string; workspace: string; branch: string; baseBranch: string }): Promise<CodeReceipt & { sentBytes: number }> {
  return withScratch(async (scratch) => {
    const { job, workspace, branch, baseBranch } = input;
    try {
      const incoming = new Incoming(stream);
      await say(stream, { job, repository: input.repository });
      const { have } = await incoming.line(haveSchema);
      const { code, tree, bundle } = await packWorkspace({ id: job, workspace, branch, baseBranch, have, scratch });
      await say(stream, { code, bytes: sizeOf(bundle) });
      await sendFile(stream, bundle);
      await stream.end();
      await incoming.line(readySchema);
      return { job, workspace, branch, head: code.head, tree, sentBytes: sizeOf(bundle) };
    } catch (error) {
      stream.reset();
      throw error;
    }
  });
}

/** Coordinator: takes a job's result back, and updates the worktree only when all of it is acceptable. */
export function receiveCode(stream: MultiplexedStream, sent: CodeReceipt, limits: { maxBytes: number }): Promise<void> {
  return withScratch(async (scratch) => {
    try {
      const incoming = new Incoming(stream);
      await say(stream, { job: sent.job });
      await stream.end();
      const { code, bytes: size } = await incoming.line(returnedSchema);
      if (size > limits.maxBytes) throw new CodeTransferError(`the returned bundle has ${size} bytes; the limit is ${limits.maxBytes}`);
      const bundle = await incoming.file(size, path.join(scratch, "bundle"));
      await acceptResult({ id: sent.job, workspace: sent.workspace, branch: sent.branch, sent, returned: code, bundle, scratch });
    } catch (error) {
      stream.reset();
      throw error;
    }
  });
}

async function takeJob(stream: MultiplexedStream, incoming: Incoming, repositories: WorkerRepositories, scratch: string): Promise<void> {
  const offer = await incoming.line(offerSchema);
  await say(stream, { have: await repositories.have(offer.repository) });
  const { code, bytes: size }: { code: SentCode; bytes: number } = await incoming.line(codeSchema);
  await repositories.start(offer.job, offer.repository, code, await incoming.file(size, path.join(scratch, "bundle")));
  await say(stream, { ready: true });
}

async function returnJob(stream: MultiplexedStream, incoming: Incoming, repositories: WorkerRepositories, scratch: string): Promise<void> {
  const { job } = await incoming.line(z.object({ job: jobId }).strict());
  const { code, bundle } = await repositories.pack(job, scratch);
  await say(stream, { code, bytes: sizeOf(bundle) });
  await sendFile(stream, bundle);
}

/** Worker: answers a code stream; false when the stream is for something else. */
export async function serveCode(stream: MultiplexedStream, repositories: WorkerRepositories): Promise<boolean> {
  const serve = { [SEND_CODE]: takeJob, [RETURN_CODE]: returnJob }[stream.label];
  if (!serve) return false;
  await withScratch(async (scratch) => {
    try {
      await serve(stream, new Incoming(stream), repositories, scratch);
    } catch (error) {
      // The coordinator decides what a failure means; a lost connection has nobody to tell.
      await say(stream, { error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) }).catch(() => {});
    }
    await stream.end().catch(() => {});
  });
  return true;
}
