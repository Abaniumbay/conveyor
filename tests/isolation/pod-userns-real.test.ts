// Real rootless Podman checks of the user namespace of a pod: a container that joins the run's pod gets the service
// user's ids from the pod, not from an option of its own (Podman 4 refuses one), and a container without a pod gets
// them from `--userns=keep-id`. Skipped, with the reason printed, unless Podman is usable here; CONVEYOR_REQUIRE_REAL_ENGINE=podman
// (set by the Podman 4.9 job of the Check workflow) makes an unusable Podman an error instead. Nothing here pulls: the
// local test image is the only one used, and every pod, container and derived image is removed afterwards.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import net from "node:net";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { podCheck } from "../../src/cli/commands/worker-doctor";
import { startHolder } from "../../src/isolation/container-holder";
import { CONTAINER_WORKSPACE, createPod, podName, removeContainer, removePod, renderContainerArgv, type ContainerLaunchSpec } from "../../src/isolation/container-launch";
import { hostPlatform } from "../../src/isolation/image-preparation";
import type { EgressInput } from "../../src/isolation/run-network";
import type { PodService } from "../../src/isolation/pod-services";
import { startScriptConfinement } from "../../src/isolation/script-launch";
import { TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(120_000);
const reason = unusableReason("podman");
if (reason) console.warn(`SKIPPED real-Podman user namespace tests: ${reason}`);

const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const USER = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
const PORT = 5432;

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  const failures: unknown[] = [];
  // Each cleanup runs inside the handler, so one that throws at once does not skip the others.
  for (const cleanup of cleanups.splice(0).reverse()) await (async () => cleanup())().catch((error: unknown) => { failures.push(error); });
  if (failures.length > 0) throw failures[0];
});

async function directory(prefix = "cv-pod-"): Promise<string> {
  const created = await shortTemporaryDirectory(prefix, { visibleInSandbox: true, socketPath: "net/service-65535.sock" });
  cleanups.push(() => rm(created, { recursive: true, force: true }));
  return created;
}

const podman = (args: string[]) => Bun.spawnSync(["podman", ...args], { stdout: "pipe", stderr: "pipe", env });
/** The lines a listing prints; a listing the engine failed is an error, never an empty list. */
const listed = (args: string[]) => {
  const done = podman(args);
  if (done.exitCode !== 0) throw new Error(`podman ${args.join(" ")} failed (exit ${done.exitCode}): ${done.stderr.toString().trim()}`);
  return done.stdout.toString().split("\n").map((line) => line.trim()).filter(Boolean);
};
/** The containers with the id of their pod ("" for none), from the engine's structured inspection of each container. */
const inventory = () => {
  const done = podman(["ps", "--all", "--format", "json"]);
  if (done.exitCode !== 0) throw new Error(`podman ps failed (exit ${done.exitCode}): ${done.stderr.toString().trim()}`);
  return (JSON.parse(done.stdout.toString() || "[]") as { Id: string; Names: string[] }[]).flatMap((entry) => {
    const inspected = podman(["inspect", "--type", "container", entry.Id]);
    // A container of something else on this machine may end between the listing and its inspection.
    if (/no such container/i.test(inspected.stderr.toString())) return [];
    if (inspected.exitCode !== 0) throw new Error(`podman inspect ${entry.Id} failed (exit ${inspected.exitCode}): ${inspected.stderr.toString().trim()}`);
    const [detail] = JSON.parse(inspected.stdout.toString()) as { Pod?: string; HostConfig: { NetworkMode: string } }[];
    return [{ id: entry.Id, name: entry.Names[0]!, pod: detail!.Pod ?? "", network: detail!.HostConfig.NetworkMode }];
  });
};
/** The id of a pod, from the engine's own inspection of it. */
const podId = (pod: string) => {
  const [id] = listed(["pod", "inspect", "--format", "{{.ID}}", pod]);
  if (!id) throw new Error(`pod ${pod} has no id`);
  return id;
};
type Inventory = ReturnType<typeof inventory>;
/** The pods and containers of the doctor's probe on this machine. */
const leftovers = () => [...listed(["pod", "ps", "--format", "{{.Name}}"]), ...listed(["ps", "--all", "--format", "{{.Names}}"])].filter((name) => /^conveyor-(pod-)?doctor-/.test(name));

/** Runs the argv with the engine and collects what it printed. */
async function launch(argv: string[]) {
  const child = Bun.spawn(["podman", ...argv], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

/** The launch of a container of a run: the specification an agent run or a script step builds, with a command. */
async function spec(base: string, command: string[], extra: Partial<ContainerLaunchSpec> = {}): Promise<ContainerLaunchSpec> {
  const workspace = path.join(base, "ws");
  await mkdir(workspace, { recursive: true });
  await chmod(workspace, 0o755);
  const environmentFile = path.join(base, "environment");
  await writeFile(environmentFile, "", { mode: 0o600 });
  return {
    engine: "podman", name: `conveyor-agent-${Math.random().toString(16).slice(2, 10)}`, image: TEST_IMAGE, platform: hostPlatform(), workdir: CONTAINER_WORKSPACE,
    mounts: [{ source: workspace, target: CONTAINER_WORKSPACE, readOnly: false }], network: { mode: "none" }, environment: {}, environmentFile, user: USER, command, ...extra,
  };
}

/** The run's pod and, in it, the run network's holder, as an agent run starts them: the pod exists first. */
async function runPod(base: string) {
  const pod = podName("userns-test", Math.random().toString(16).slice(2, 10));
  await mkdir(path.join(base, "net"), { recursive: true });
  await createPod("podman", pod, undefined, env, 30_000);
  let holder: Awaited<ReturnType<typeof startHolder>>;
  try {
    holder = await startHolder({
      directory: path.join(base, "net"), forwards: [], pod,
      engine: { engine: "podman", executable: "podman", env, image: TEST_IMAGE, platform: hostPlatform(), user: USER, timeoutMs: 30_000, readyTimeoutMs: 30_000 },
    });
  } catch (error) {
    await removePod("podman", pod, env, 30_000).catch(() => undefined);
    throw error;
  }
  // Run in reverse: the pod goes first and takes its members with it (the holder included), then the holder is closed, which finds it gone.
  cleanups.push(() => holder.close());
  cleanups.push(async () => {
    await removePod("podman", pod, env, 30_000);
    const remaining = listed(["ps", "--all", "--format", "{{.Names}}"]);
    if (remaining.includes(holder.name)) throw new Error(`the holder ${holder.name} outlived the removal of its pod ${pod}`);
  });
  return { pod, holder };
}

(reason ? describe.skip : describe)("the user namespace of a container in a pod and of one without, in a real podman", () => {
  test("AC-7.1: the harness container in the run's pod, in the holder's network, starts and runs as the service user", async () => {
    const base = await directory();
    const { pod, holder } = await runPod(base);
    const container = await spec(base, ["sh", "-c", "id -u; id -g"], { pod, network: { mode: "container", name: holder.name } });
    const argv = renderContainerArgv(container);
    cleanups.push(() => removeContainer("podman", "podman", container.name, env, 30_000));
    const { stdout, stderr, code } = await launch(argv);
    expect(stderr).not.toContain("--userns and --pod cannot be set together");
    expect(code).toBe(0);
    expect(stdout.trim().split("\n")).toEqual([String(USER.uid), String(USER.gid)]);
  });

  test("AC-8.1: a file a container of the pod writes to /workspace belongs on the host to the service user", async () => {
    const base = await directory();
    const { pod, holder } = await runPod(base);
    const container = await spec(base, ["sh", "-c", "echo hi > /workspace/made.txt"], { pod, network: { mode: "container", name: holder.name } });
    cleanups.push(() => removeContainer("podman", "podman", container.name, env, 30_000));
    const { stderr, code } = await launch(renderContainerArgv(container));
    expect(stderr).not.toContain("cannot be set together");
    expect({ code, stderr }).toMatchObject({ code: 0 });
    const file = path.join(base, "ws", "made.txt");
    expect(await readFile(file, "utf8")).toBe("hi\n");
    const { uid, gid } = await stat(file);
    expect([uid, gid]).toEqual([USER.uid, USER.gid]);
  });

  test("AC-11.1: a container without a pod keeps --userns=keep-id and writes files of the service user", async () => {
    const base = await directory();
    const container = await spec(base, ["sh", "-c", "id -u; echo hi > /workspace/made.txt"]);
    const argv = renderContainerArgv(container);
    expect(argv).toContain("--userns=keep-id");
    cleanups.push(() => removeContainer("podman", "podman", container.name, env, 30_000));
    const { stdout, code } = await launch(argv);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(String(USER.uid));
    const { uid, gid } = await stat(path.join(base, "ws", "made.txt"));
    expect([uid, gid]).toEqual([USER.uid, USER.gid]);
  });
});

/** An image that serves "pong" on the port, built from the test image without pulling and removed afterwards; its tag is its own. */
async function serviceImage(): Promise<PodService> {
  const tag = `conveyor-test-service-${Math.random().toString(16).slice(2, 12)}:local`;
  const base = await directory("cv-svc-");
  await mkdir(path.join(base, "www"));
  await writeFile(path.join(base, "www", "index.html"), "pong\n");
  await chmod(path.join(base, "www", "index.html"), 0o644);
  // The page is part of the image: the service runs as the service user and has no folder of its own to write.
  await writeFile(path.join(base, "Containerfile"), `FROM ${TEST_IMAGE}\nCOPY www /www\nCMD ["httpd", "-f", "-v", "-p", "${PORT}", "-h", "/www"]\n`);
  const built = podman(["build", "--pull=never", "--tag", tag, "--file", path.join(base, "Containerfile"), base]);
  if (built.exitCode !== 0) throw new Error(`the test service image could not be built: ${built.stderr.toString()}`);
  cleanups.push(() => {
    const removed = podman(["rmi", "--force", tag]);
    if (removed.exitCode !== 0) throw new Error(`the test service image ${tag} could not be removed: ${removed.stderr.toString().trim()}`);
  });
  return {
    name: "web", image: { reference: tag, pull: "missing" }, ports: [PORT], environment: {}, values: {},
    // Ready when the page itself is served, not merely when something listens.
    readiness: { command: ["sh", "-c", `wget -q -O - http://127.0.0.1:${PORT}/ | grep -q pong`], intervalMs: 200, timeoutMs: 30_000 },
  };
}

/** What a started step looks like: its launch command, its own pod (the one the script names) and the machine's containers. */
type Started = { argv: string[]; pod: { id: string; name: string }; containers: Inventory };

/** A script step with the service, started as a worker starts it; the script asks the service on 127.0.0.1 directly, with no proxy. */
async function serviceStep(egress: EgressInput | undefined, observe?: (started: Started) => void) {
  const web = await serviceImage();
  const base = await directory();
  const [folder, scripts] = [path.join(base, "ws"), path.join(base, "scripts")];
  await Promise.all([mkdir(folder), mkdir(scripts)]);
  const script = path.join(scripts, "ask.sh");
  await writeFile(script, `printf 'GET / HTTP/1.0\\r\\n\\r\\n' | nc 127.0.0.1 ${PORT} | tail -n 1\n`);
  const confinement = await startScriptConfinement({
    confinement: "container", pod: true, key: "ask", folder, script, interpreter: ["sh"], grants: [], hidden: [], user: USER,
    directories: { directory: path.join(base, "run"), network: path.join(base, "net"), home: path.join(base, "run/home"), scratch: path.join(base, "run/scratch") },
    egress, runtime: { engine: "podman", owner: "pod-userns-test" }, image: { reference: TEST_IMAGE, pull: "missing" }, environment: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    cache: undefined, resources: undefined, graceMs: 30_000, services: [web],
  });
  cleanups.push(() => confinement.close());
  const pod = confinement.argv[confinement.argv.indexOf("--pod") + 1]!;
  observe?.({ argv: confinement.argv, pod: { id: podId(pod), name: pod }, containers: inventory() });
  const child = Bun.spawn(confinement.argv, { env: confinement.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  await confinement.close();
  return { stdout, stderr, code };
}

/** A policy whose names resolve to an unroutable address that `dial` replaces with a local listener. */
async function policy(): Promise<EgressInput> {
  const server = net.createServer((connection) => { connection.on("error", () => undefined); connection.end(""); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as net.AddressInfo).port;
  return { httpsHosts: ["registry.example.com"], controlPlaneHosts: undefined, resolve: async () => ["203.0.113.7"], dial: () => net.connect(port, "127.0.0.1") };
}

(reason ? describe.skip : describe)("the services of a script step in the pod of a real podman", () => {
  /** The members of the step's own pod by kind: another Conveyor on this machine has containers of the same names. */
  const members = ({ pod, containers }: Started) => {
    const own = containers.filter((container) => container.pod === pod.id);
    return { own, holders: own.filter(({ name }) => name.startsWith("conveyor-net-")), services: own.filter(({ name }) => name.startsWith("conveyor-service-")) };
  };
  /** What is left of the step: its pod and the containers seen in it. */
  const remains = (started: Started) => {
    const names = new Set([started.pod.name, ...members(started).own.map(({ name }) => name)]);
    return [...listed(["pod", "ps", "--format", "{{.Name}}"]), ...listed(["ps", "--all", "--format", "{{.Names}}"])].filter((name) => names.has(name));
  };

  test("AC-9.1: without an egress policy the service in the pod's own loopback network is ready and the script reaches it on 127.0.0.1", async () => {
    let seen: Started | undefined;
    const { stdout, stderr, code } = await serviceStep(undefined, (started) => { seen = started; });
    expect({ code, stdout: stdout.trim() }, stderr).toEqual({ code: 0, stdout: "pong" });
    // The pod has its own network: no holder, and neither the service nor the script names a network.
    const { holders, services } = members(seen!);
    expect(holders).toEqual([]);
    expect(services).toHaveLength(1);
    expect(seen!.argv).not.toContain("--network");
    expect(remains(seen!)).toEqual([]);
  });

  test("AC-10.1: with an egress policy the holder is a member of the pod, the service and the script join its network, and the script reaches the service on 127.0.0.1", async () => {
    let seen: Started | undefined;
    const { stdout, stderr, code } = await serviceStep(await policy(), (started) => { seen = started; });
    expect({ code, stdout: stdout.trim() }, stderr).toEqual({ code: 0, stdout: "pong" });
    const { holders, services } = members(seen!);
    expect(holders).toHaveLength(1);
    expect(services).toHaveLength(1);
    // Podman 4.9 lets a member of a pod only join the network of a container of the same pod: both are members of this step's pod.
    // The service joined this very holder's network, and so did the script.
    expect([`container:${holders[0]!.id}`, `container:${holders[0]!.name}`]).toContain(services[0]!.network);
    expect(seen!.argv[seen!.argv.indexOf("--network") + 1]).toBe(`container:${holders[0]!.name}`);
    expect(remains(seen!)).toEqual([]);
  });
});

/** A `podman` first on PATH that refuses a container of a pod as Podman 4 refuses a user namespace on one. */
async function refusingPodman(): Promise<void> {
  const bin = await directory("cv-refuse-");
  const real = Bun.which("podman")!;
  const program = path.join(bin, "podman");
  await writeFile(program, `#!/bin/sh\ncase " $* " in *" --pod "*) echo "Error: --userns and --pod cannot be set together" >&2; exit 125;; esac\nexec "${real}" "$@"\n`);
  await chmod(program, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  cleanups.push(() => { process.env.PATH = before; });
}

(reason ? describe.skip : describe)("the pod check of the worker doctor in a real podman", () => {
  const account = { name: "tester", ...USER };

  test("AC-12.2 AC-14.4: the check is ok and leaves no pod and no container", async () => {
    const before = leftovers();
    const check = await podCheck(account);
    expect(check).toMatchObject({ name: "Pod", status: "ok" });
    expect(leftovers()).toEqual(before);
  });

  test("AC-14.4: a refusal of the container fails the check with the engine's error and leaves nothing", async () => {
    const before = leftovers();
    await refusingPodman();
    const check = await podCheck(account);
    expect(check).toMatchObject({ name: "Pod", status: "fail", detail: expect.stringContaining("--userns and --pod cannot be set together") });
    expect(leftovers()).toEqual(before);
  });
});
