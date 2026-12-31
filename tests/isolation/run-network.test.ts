import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

import { startProcess } from "../../src/execution/local";
import { startRunNetwork, type RunNetwork } from "../../src/isolation/run-network";
import { bwrapUnavailableReason } from "../support/bwrap";
import { fakeBwrap } from "../support/fake-vanishing-bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED run network launch tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
setDefaultTimeout(30_000);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

let counter = 0;
/** A live run network under a fresh sibling directory outside /tmp (Bubblewrap masks the sockets of /tmp's private copy away). */
async function network(root: string): Promise<{ network: RunNetwork; directory: string; sockets: string[] }> {
  const directory = path.join(root, `n${counter++}`);
  const started = await startRunNetwork({ directory, policy: { httpsHosts: [], controlPlaneHosts: [] } });
  cleanups.push(() => started.close());
  return { network: started, directory, sockets: [path.join(directory, "data.sock")] };
}

async function root(): Promise<string> {
  const created = await shortTemporaryDirectory("conveyor-rn-", { socketPath: "n10/control.sock", visibleInSandbox: true });
  cleanups.push(() => rm(created, { recursive: true, force: true }));
  return created;
}

const RAN = [process.execPath, "-e", 'console.log("ran")'];

/** The launch through the production spawn, with `bwrap` replaced by `bubblewrap` when given. */
async function spawn(launch: { argv: string[]; env: Record<string, string> }, bubblewrap?: string) {
  const argv = bubblewrap ? [bubblewrap, ...launch.argv.slice(1)] : launch.argv;
  const process_ = startProcess({ argv, env: launch.env }, "/", "", false);
  const [stdout, stderr, code] = await Promise.all([new Response(process_.stdout).text(), new Response(process_.stderr).text(), process_.exited]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), code };
}

const masks = (call: string | undefined, socket: string) => (call ?? "").includes(`--ro-bind /dev/null ${socket}`);

describeSandbox("a run network launch in a real bubblewrap run", () => {
  test("a socket of another run network that is gone when the launch starts neither fails it nor comes back", async () => {
    const base = await root();
    const [own, other] = [await network(base), await network(base)];
    const launch = own.network.wrap({ PATH: process.env.PATH ?? "" }, () => RAN);
    expect(launch.argv).toContain(other.sockets[0]!);
    await rm(other.directory, { recursive: true, force: true });
    const result = await spawn(launch);
    expect(result).toMatchObject({ code: 0, stdout: "ran" });
    expect(existsSync(other.sockets[0]!)).toBe(false);
  });

  test("a socket that vanishes while bubblewrap makes its mounts is left out of the launch, one by one, and the others stay masked", async () => {
    const base = await root();
    const [own, first, second, staying] = [await network(base), await network(base), await network(base), await network(base)];
    const fake = await fakeBwrap(path.join(base, "fake"), { vanish: [first.sockets[0]!, second.sockets[0]!] });
    const result = await spawn(own.network.wrap({ PATH: process.env.PATH ?? "" }, () => RAN), fake.executable);
    expect(result).toMatchObject({ code: 0, stdout: "ran", stderr: "" });
    const calls = await fake.calls();
    expect(calls).toHaveLength(3);
    expect(masks(calls[0], first.sockets[0]!) && masks(calls[0], second.sockets[0]!)).toBe(true);
    expect(!masks(calls[1], first.sockets[0]!) && masks(calls[1], second.sockets[0]!)).toBe(true);
    expect(!masks(calls[2], first.sockets[0]!) && !masks(calls[2], second.sockets[0]!) && masks(calls[2], staying.sockets[0]!)).toBe(true);
  });

  test("any other bubblewrap failure, and a mount-table error that does not name a vanished mask, fails once with bubblewrap's own message", async () => {
    const base = await root();
    const own = await network(base);
    const live = await network(base);
    const launch = () => own.network.wrap({ PATH: process.env.PATH ?? "" }, () => RAN);
    const missing = "bwrap: Can't find source path /does/not/exist: No such file or directory";
    const unrelated = `bwrap: Can't bind mount /oldroot/dev/null on /var/tmp/not-masked/x: Unable to find "/var/tmp/not-masked/x" in mount table`;
    const stillThere = `bwrap: Can't bind mount /oldroot/dev/null on ${live.sockets[0]}: Unable to find "${live.sockets[0]}" in mount table`;
    for (const [index, failure] of [missing, unrelated, stillThere].entries()) {
      const fake = await fakeBwrap(path.join(base, `failing${index}`), { failure });
      const result = await spawn(launch(), fake.executable);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(failure);
      expect(await fake.calls()).toHaveLength(1);
    }
  });

  test("another run network's socket that stays in place cannot be connected to from inside the launch", async () => {
    const base = await root();
    const [own, other] = [await network(base), await network(base)];
    const probe = `require("node:net").connect(${JSON.stringify(other.sockets[0])}).on("connect", () => { console.log("connected"); process.exit(0); }).on("error", () => { console.log("error"); process.exit(0); })`;
    const result = await spawn(own.network.wrap({ PATH: process.env.PATH ?? "" }, () => [process.execPath, "-e", probe]));
    expect(result).toMatchObject({ code: 0, stdout: "error" });
  });
});
