// The one real-Podman check of a memory kill, through a real worker (WorkerJobs over the local backend) and the real task. Skipped, with
// the reason, unless a rootless Podman and the test image are usable here (see tests/support/container-engine.ts); in the Real Podman
// 4.9 job (CONVEYOR_REQUIRE_REAL_ENGINE=podman) an engine that cannot run it fails the file. The limit is small, swap is off, and the script
// allocates until the kernel kills it, then ends at once: the container is gone (`--rm`) the moment it ends, so only the record the container
// wrote itself can tell of the kill. What Conveyor does with a record is tested on a fake engine (tests/execution/remote.test.ts and others).
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";

import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { git, NOTHING, OK, remoteWorld } from "../support/remote-world";

setDefaultTimeout(120_000);
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Doubles a string until the kernel kills the process; `timeout` only guards a host whose engine does not enforce the limit. */
const ALLOCATE = `timeout 60 awk 'BEGIN { s = "xxxxxxxxxxxxxxxx"; while (1) s = s s }'`;
/** The engine really enforced the limit: the process died by SIGKILL. Anything else fails the step in a way that is no out-of-memory stop. */
const KILLED = `[ "$?" -eq 137 ] || exit 4`;
/** The script looks into its own copy of the worktree right after the kill: an `oom` that is not the repository's is a file of the engine. */
const NO_OOM = `[ ! -e oom ] || exit 5`;
const WORLD = { realEngine: true, root: { image: { reference: TEST_IMAGE }, resources: { memory: "64MiB" } } };

const reason = unusableReason(REAL_ENGINES[0]);
(reason ? describe.skip : describe)("a script step in a real podman container that has a process killed for memory", () => {
  test("AC-1.5: a step that reports success after the kill passes, with exactly one warning, and its returned worktree is clean", async () => {
    const w = await remoteWorld(cleanups, WORLD);
    const outcome = await w.run(`cat > /dev/null; ${ALLOCATE}; ${KILLED}; ${NO_OOM}; ${OK}`);
    expect(outcome).toMatchObject({ status: "pass", output: { passed: true } });
    const warnings = w.store.events().read({ issueId: "i1" }).filter((event) => event.type === "step.memoryKilled");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.payload).toMatchObject({ kind: "script", memory: 64 * 1024 ** 2 });
    // The record's peak is a positive whole number; how close it is to the limit is not asserted.
    const { peak } = warnings[0]!.payload as { peak: number };
    expect(Number.isInteger(peak) && peak > 0).toBe(true);
    expect(git(w.workspace, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(existsSync(path.join(w.workspace, "oom"))).toBe(false);
    expect(Bun.spawnSync(["find", w.base, "-name", "oom", "-type", "f"]).stdout.toString()).toBe("");
    expect(await w.leftovers()).toEqual(NOTHING);
  });
});
