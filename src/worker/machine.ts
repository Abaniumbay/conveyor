// Which machine a process runs on, as the coordinator can compare it without learning the machine's own id. The
// identity is for display and `conveyor doctor` only: it never decides who may connect or where a job runs.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

/** What the identity is read from; tests replace it. */
export const machineSource = {
  /** The machine's own id, or null when the system has none. */
  read: async (): Promise<string | null> => {
    for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      const id = (await readFile(file, "utf8").catch(() => "")).trim();
      if (id) return id;
    }
    return null;
  },
};

/** A hash of the machine id, tied to Conveyor so it is no id of any other program; null when there is no machine id. */
export async function machineIdentity(): Promise<string | null> {
  const id = await machineSource.read();
  return id ? createHash("sha256").update(`conveyor-machine:${id}`).digest("hex").slice(0, 32) : null;
}
