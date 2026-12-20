// The session records of a run that cannot see the service's own: it gets a copy of the one it resumes, and what it
// wrote is taken back when it ends.

import type { Dirent } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { readRegularFile } from "../../core/paths";

/** The regular files below a directory; links are left out. */
async function files(root: string, prefix = ""): Promise<string[]> {
  const entries: Dirent[] = await readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(entries.map(async (entry) => {
    const relative = path.join(prefix, entry.name);
    return entry.isDirectory() ? files(root, relative) : entry.isFile() ? [relative] : [];
  }));
  return found.flat();
}

/** Whether a record belongs to the session: its file or folder is named after it. */
const belongsTo = (relative: string, sessionId: string | undefined) =>
  sessionId !== undefined && relative.split(path.sep).some((part) => part === sessionId || part === `${sessionId}.jsonl`);

/** Copies the records of one session, and of no other, into a run's private directory. */
export async function lendSession(service: string, run: string, sessionId: string | undefined): Promise<void> {
  await mkdir(run, { recursive: true, mode: 0o700 });
  for (const relative of await files(service)) if (belongsTo(relative, sessionId)) await copy(service, run, relative, "w");
}

/** Takes a run's records back. The agent could write there, so a record of another session is never replaced. */
export async function returnSessions(run: string, service: string, sessionId: string | undefined): Promise<void> {
  for (const relative of await files(run)) {
    await copy(run, service, relative, belongsTo(relative, sessionId) ? "w" : "wx").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }
}

async function copy(from: string, to: string, relative: string, flag: "w" | "wx"): Promise<void> {
  const content = await readRegularFile(path.join(from, relative));
  if (!content) return;
  const target = path.join(to, relative);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, content, { mode: 0o600, flag });
}
