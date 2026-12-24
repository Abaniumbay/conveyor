// conveyor worker doctor: what this machine needs to run jobs for a coordinator, and how to add what is missing.

import { randomUUID } from "node:crypto";
import { access, constants, mkdir, mkdtemp, readFile, rm, stat, statfs, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";

import { assertServiceUser, CONTAINER_WORKSPACE, createPod, podName, removeContainer, removePod, renderContainerArgv, runEngine } from "../../isolation/container-launch";
import { hostPlatform } from "../../isolation/image-preparation";
import { probeCoordinator } from "../../worker/client";
import { coordinatorUrl } from "../../worker/protocol";
import { EXIT } from "../args";
import { printJson, type Command } from "../command";
import { printChecks, type DoctorCheck } from "./doctor";
import { installedHarnesses, podmanInfo, readIdentity, versionOf, type PodmanInfo } from "./worker";
import { installedUnit, systemd } from "./service";

const GIB = 1024 ** 3;
/** A job's images and code do not fit in less. */
const NEEDED_SPACE = 10 * GIB;
const MAX_CLOCK_DIFFERENCE_MS = 30_000;
const SUBORDINATE_IDS = 65_536;

/** What the checks read of the machine; tests replace it. */
export const machine = {
  user: (): { name: string; uid: number; gid: number } => { const { username, uid, gid } = userInfo(); return { name: username, uid, gid }; },
  /** A file of the system, or null. */
  read: (file: string): Promise<string | null> => readFile(file, "utf8").catch(() => null),
  exists: (file: string): Promise<boolean> => stat(file).then(() => true, () => false),
  /** How long the pod probe waits for each engine call. */
  engineTimeoutMs: 30_000,
  freeBytes: async (folder: string): Promise<number> => { const { bavail, bsize } = await statfs(folder); return bavail * bsize; },
};

const gibibytes = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;

function accountCheck({ name, uid, gid }: ReturnType<typeof machine.user>): DoctorCheck {
  try {
    assertServiceUser({ uid, gid });
    return { name: "Account", status: "ok", detail: name };
  } catch {
    return { name: "Account", status: "fail", detail: "a worker cannot run as root", fix: "run it under an ordinary account" };
  }
}

async function podmanCheck(version: string | null, info: PodmanInfo | Error): Promise<DoctorCheck> {
  const check = (status: DoctorCheck["status"], detail: string, fix?: string): DoctorCheck => ({ name: "Podman", status, detail, ...(fix ? { fix } : {}) });
  if (!version) return check("fail", "not installed", "install Podman 4 or later (Debian, Ubuntu, Raspberry Pi OS: sudo apt install podman uidmap)");
  if (Number.parseInt(version, 10) < 4) return check("fail", `${version} is too old`, "install Podman 4 or later");
  if (info instanceof Error) return check("fail", `${version} does not work for this account: ${info.message}`, "run podman info and solve what it reports");
  return check("ok", version);
}

/** Podman's `--init` needs an init binary on the host: creating (not starting) a container of an empty root folder shows whether it can have one, without an image. */
async function initCheck(): Promise<DoctorCheck> {
  const name = "Init process";
  const installInit = "install an init binary: sudo apt install catatonit (Debian, Ubuntu, Raspberry Pi OS), or set init_path in containers.conf";
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const container = `conveyor-doctor-${randomUUID()}`;
  const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  let folder: string;
  try {
    folder = await mkdtemp(path.join(tmpdir(), "conveyor-init-"));
  } catch (error) {
    return { name, status: "fail", detail: `a container with an init process could not be tried: no temporary folder (${reason(error)})`, fix: "make TMPDIR name a folder this account can write to" };
  }
  let attempt: { code: number | null; stderr: string; timedOut: boolean } | Error;
  try {
    attempt = await runEngine("podman", ["create", "--init", "--name", container, "--rootfs", folder, "/conveyor-probe"], environment, 30_000);
  } catch (error) {
    attempt = error instanceof Error ? error : new Error(String(error));
  }
  try {
    try {
      // The client may have been killed or failed before it finished: the container is removed, and confirmed gone, whatever happened.
      await removeContainer("podman", "podman", container, environment, 30_000);
    } catch (error) {
      return { name, status: "fail", detail: `the container of the init probe could not be removed: ${reason(error)}`, fix: `run podman rm --force ${container}` };
    }
    if (attempt instanceof Error) return { name, status: "fail", detail: `a container with an init process could not be tried: ${attempt.message}`, fix: "run podman create --init --rootfs <an empty folder> /probe and solve what it reports" };
    const { code, stderr, timedOut } = attempt;
    if (timedOut) return { name, status: "fail", detail: "creating a container with an init process took more than 30 seconds", fix: "run podman info and solve what it reports" };
    if (code === 0) return { name, status: "ok", detail: "a container can be started with an init process" };
    const message = stderr.trim().slice(0, 300);
    return /catatonit|init binary|init_path|podman-init/i.test(stderr)
      ? { name, status: "fail", detail: `a container cannot be started with an init process: ${message}`, fix: installInit }
      : { name, status: "fail", detail: `a container with an init process could not be tried: ${message}`, fix: "run podman create --init --rootfs <an empty folder> /probe and solve what it reports" };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A static program that exits with 0 (Linux, 64-bit), for the machine's own processor: the probe's root folder holds nothing else. */
function probeProgram(): Buffer {
  const machines: Record<string, { machine: number; code: number[] }> = {
    x64: { machine: 0x3e, code: [0x31, 0xff, 0xb8, 0x3c, 0, 0, 0, 0x0f, 0x05] },
    arm64: { machine: 0xb7, code: [0x00, 0x00, 0x80, 0xd2, 0xa8, 0x0b, 0x80, 0xd2, 0x01, 0x00, 0x00, 0xd4] },
  };
  const found = machines[process.arch];
  if (!found) throw new Error(`no probe program for the ${process.arch} processor`);
  const file = Buffer.alloc(120 + found.code.length);
  file.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  file.writeUInt16LE(2, 16); file.writeUInt16LE(found.machine, 18); file.writeUInt32LE(1, 20);
  file.writeBigUInt64LE(0x400078n, 24); file.writeBigUInt64LE(64n, 32);
  file.writeUInt16LE(64, 52); file.writeUInt16LE(56, 54); file.writeUInt16LE(1, 56);
  file.writeUInt32LE(1, 64); file.writeUInt32LE(5, 68);
  file.writeBigUInt64LE(0x400000n, 80); file.writeBigUInt64LE(0x400000n, 88);
  file.writeBigUInt64LE(BigInt(file.length), 96); file.writeBigUInt64LE(BigInt(file.length), 104); file.writeBigUInt64LE(0x1000n, 112);
  Buffer.from(found.code).copy(file, 120);
  return file;
}

/**
 * A run starts its containers in a pod, and an engine may refuse the pod's or the container's options (Podman 4 refuses a user namespace on a
 * container that joins a pod). The probe creates a pod and runs a container in it with the options of a run: its root folder holds one program that exits at once.
 */
export async function podCheck(user: ReturnType<typeof machine.user>): Promise<DoctorCheck> {
  const name = "Pod";
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const limit = machine.engineTimeoutMs;
  const pod = podName("doctor", randomUUID());
  const container = `conveyor-doctor-${randomUUID()}`;
  const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  let folder: string | null = null;
  let problem: string | null = null;
  let fix = "";
  try {
    folder = await mkdtemp(path.join(tmpdir(), "conveyor-pod-"));
    const root = path.join(folder, "root");
    // The root folder holds the working directory the run's options declare, and the program.
    await mkdir(path.join(root, CONTAINER_WORKSPACE.slice(1)), { recursive: true });
    await writeFile(path.join(root, "conveyor-probe"), probeProgram(), { mode: 0o755 });
    await writeFile(path.join(folder, "environment"), "");
    try {
      await createPod("podman", pod, undefined, environment, limit);
    } catch (error) {
      problem = `a pod could not be created: ${reason(error).slice(0, 300)}`;
      fix = `Podman refused to create a pod that keeps the service user's ids (the user namespace mapping a run gives its pod): solve what the message says (run podman info; Podman 4.0 or later is needed; a rootless Podman needs uidmap and subuid and subgid ranges), then run conveyor worker doctor again; if a pod named ${pod} is left, remove it with podman pod rm --force --time 0 ${pod}`;
    }
    if (problem === null) {
      const argv = renderContainerArgv({
        engine: "podman", name: container, pod, image: root, platform: hostPlatform(), workdir: CONTAINER_WORKSPACE, mounts: [],
        network: { mode: "none" }, environment: {}, environmentFile: path.join(folder, "environment"), user, command: ["/conveyor-probe"],
      });
      // The root folder stands for the image: the engine runs it with its own root file system.
      argv.splice(argv.indexOf(root), 0, "--rootfs");
      const attempt = await runEngine("podman", argv, environment, limit);
      if (attempt.timedOut) {
        problem = `running a container in a pod timed out after ${limit}ms`;
        fix = `a container that joins a pod made with the user namespace mapping did not start in time: run podman info, end any podman process that hangs, and solve what it reports, then run conveyor worker doctor again; if a pod named ${pod} is left, remove it with podman pod rm --force --time 0 ${pod}`;
      } else if (attempt.code !== 0) {
        problem = `a container could not be run in a pod: ${attempt.stderr.trim().slice(0, 300) || `exit ${attempt.code}`}`;
        fix = `a container could not join the pod that keeps the service user's ids: upgrade Podman or its configuration as the message says (a rootless Podman needs uidmap, subuid and subgid ranges, and an init binary such as catatonit), then run conveyor worker doctor again; if a pod named ${pod} is left, remove it with podman pod rm --force --time 0 ${pod}`;
      }
    }
  } catch (error) {
    problem = `a pod could not be tried: ${reason(error).slice(0, 300)}`;
    fix = "make TMPDIR name a folder this account can write to, and run podman info";
  }
  try {
    // The pod takes its container with it; the client may have been killed or failed before it finished, so the removal is confirmed whatever happened.
    await removePod("podman", pod, environment, limit);
  } catch (error) {
    problem = `${problem ? `${problem}; ` : ""}the pod of the probe could not be removed: ${reason(error)}`;
    fix = `${fix ? `${fix}; then ` : ""}run podman pod rm --force --time 0 ${pod}`;
  }
  if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  return problem === null ? { name, status: "ok", detail: "a container can be started in a pod" } : { name, status: "fail", detail: problem, fix };
}

/** The pod probe needs what the init probe needs (a temporary folder, an init binary) and a service account: where those fail, the other checks already say so. */
async function containerChecks(user: ReturnType<typeof machine.user>): Promise<DoctorCheck[]> {
  const init = await initCheck();
  return init.status === "ok" && user.uid !== 0 ? [init, await podCheck(user)] : [init];
}

async function userNamespaceCheck({ name, uid }: ReturnType<typeof machine.user>): Promise<DoctorCheck> {
  const short: string[] = [];
  for (const file of ["/etc/subuid", "/etc/subgid"]) {
    const lines = ((await machine.read(file)) ?? "").split("\n").map((line) => line.split(":"));
    const ids = lines.filter(([owner]) => owner === name || owner === String(uid)).reduce((sum, [, , count]) => sum + (Number(count) || 0), 0);
    if (ids < SUBORDINATE_IDS) short.push(file);
  }
  return short.length === 0
    ? { name: "User namespaces", status: "ok", detail: "the account has subordinate ids" }
    : { name: "User namespaces", status: "fail", detail: `${name} has fewer than ${SUBORDINATE_IDS} subordinate ids in ${short.join(" and ")}`, fix: `sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 ${name} && podman system migrate (choose another range if another account has this one)` };
}

async function lingeringCheck(name: string): Promise<DoctorCheck> {
  return (await machine.exists(path.join("/var/lib/systemd/linger", name)))
    ? { name: "Lingering", status: "ok", detail: "the account's services run without a login" }
    : { name: "Lingering", status: "fail", detail: "containers cannot be limited, or end, when nobody is logged in", fix: `sudo loginctl enable-linger ${name}` };
}

async function limitChecks(info: PodmanInfo): Promise<DoctorCheck[]> {
  const given = info.host.cgroupControllers ?? [];
  const kernel = (await machine.read("/sys/fs/cgroup/cgroup.controllers"))?.trim().split(/\s+/) ?? null;
  const delegate = "let systemd delegate it: put [Service] and Delegate=cpu memory pids, each on a line, in /etc/systemd/system/user@.service.d/delegate.conf and restart the machine";
  return (["memory", "cpu"] as const).map((controller) => {
    const name = controller === "memory" ? "Memory limit" : "CPU limit";
    if (given.includes(controller)) return { name, status: "ok", detail: "a container can be held to it" };
    const detail = `a container cannot be held to it, so a step with resources.${controller === "memory" ? "memory" : "cpus"} never runs here`;
    if (!kernel) return { name, status: "warn", detail, fix: "start the machine with cgroup v2: add systemd.unified_cgroup_hierarchy=1 to the kernel's command line" };
    if (kernel.includes(controller)) return { name, status: "warn", detail, fix: delegate };
    return { name, status: "warn", detail, fix: `add cgroup_enable=${controller} to the kernel's command line (Raspberry Pi OS: the one line of /boot/firmware/cmdline.txt) and restart the machine` };
  });
}

async function spaceChecks(folders: readonly (readonly [string, string])[]): Promise<DoctorCheck[]> {
  return Promise.all(folders.map(async ([what, folder]): Promise<DoctorCheck> => {
    const name = `Disk space for ${what}`;
    const free = await machine.freeBytes(folder).catch(() => null);
    if (free === null) return { name, status: "warn", detail: `${folder} could not be measured` };
    const detail = `${gibibytes(free)} free at ${folder}`;
    return free >= NEEDED_SPACE ? { name, status: "ok", detail } : { name, status: "warn", detail, fix: `free at least ${gibibytes(NEEDED_SPACE)}, or move the folder to a larger disk` };
  }));
}

async function coordinatorChecks(address: string): Promise<DoctorCheck[]> {
  try {
    await probeCoordinator(address);
  } catch (error) {
    return [{ name: "Connection", status: "fail", detail: `${address}: ${error instanceof Error ? error.message : String(error)}`, fix: "check this machine's network and clock, that Conveyor runs on the coordinator, and that its reverse proxy passes WebSocket connections on" }];
  }
  const checks: DoctorCheck[] = [{ name: "Connection", status: "ok", detail: `the coordinator answers at ${address}` }];
  const asked = Date.now();
  const told = await fetch(coordinatorUrl(address).replace(/^ws/, "http"), { signal: AbortSignal.timeout(10_000) }).then(({ headers }) => Date.parse(headers.get("date") ?? ""), () => NaN);
  const difference = Math.abs(told - (asked + Date.now()) / 2);
  if (Number.isNaN(difference)) return checks;
  const name = "Clock";
  return [...checks, difference <= MAX_CLOCK_DIFFERENCE_MS
    ? { name, status: "ok", detail: "agrees with the coordinator's" }
    : { name, status: "warn", detail: `${Math.round(difference / 1000)} seconds away from the coordinator's`, fix: "sudo timedatectl set-ntp true" }];
}

/** On the coordinator's machine: the worker's account must not be able to read the coordinator's Conveyor home. */
async function coordinatorHomeCheck({ name, uid }: ReturnType<typeof machine.user>): Promise<DoctorCheck[]> {
  const unit = await installedUnit();
  if (!unit) return [];
  const home = path.resolve(unit.home);
  if (!(await machine.exists(home))) return [];
  const check = "Coordinator's home";
  const owner = unit.account ? await systemd.account(unit.account).catch(() => null) : null;
  const same = owner ? owner.uid === uid : unit.account === name || unit.account === String(uid);
  const readable = same || await Promise.any([access(home, constants.R_OK), access(home, constants.X_OK)]).then(() => true, () => false);
  return [readable
    ? { name: check, status: "fail", detail: `${name} can read ${home}, the Conveyor home of the account that runs the coordinator${same ? ", which is this account" : ""}`, fix: same ? "run the worker under a separate account (docs/workers.md)" : `sudo chmod 700 ${home}` }
    : { name: check, status: "ok", detail: `${name} cannot read ${home}` }];
}

export async function workerChecks(home: string): Promise<DoctorCheck[]> {
  const user = machine.user();
  const version = await versionOf("podman");
  const [info, harnesses, identity, prefix, homeExists] = await Promise.all([
    version ? podmanInfo().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))) : new Error("not installed"),
    installedHarnesses(), readIdentity(home).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))), systemd.prefix(), machine.exists(home),
  ]);
  const found = Object.entries(harnesses).map(([harness, number]) => `${harness} ${number}`);
  const works = info instanceof Error ? null : info;
  const podman = await podmanCheck(version, info);
  return [
    accountCheck(user),
    ...(await coordinatorHomeCheck(user)),
    podman,
    ...(works && podman.status === "ok" ? await containerChecks(user) : []),
    await userNamespaceCheck(user),
    await lingeringCheck(user.name),
    ...(works ? await limitChecks(works) : []),
    ...(await spaceChecks([["code", homeExists ? home : path.dirname(home)], ...(works?.store ? [["images", works.store.graphRoot] as const] : [])])),
    found.length > 0
      ? { name: "Harnesses", status: "ok", detail: found.join(", ") }
      : { name: "Harnesses", status: "warn", detail: "none found, so only script steps run here", fix: "install claude or codex on this account's PATH, without logging in" },
    prefix
      ? { name: "Upgrades", status: "ok", detail: "as a service, it follows the coordinator's release" }
      : { name: "Upgrades", status: "warn", detail: "this conveyor is not an installed release, so the worker cannot follow the coordinator's", fix: "install a release with install.sh" },
    ...(identity instanceof Error
      ? [{ name: "Connection", status: "fail" as const, detail: identity.message, fix: "run conveyor worker enroll <name> on the coordinator, then conveyor worker join <coordinator-url> here" }]
      : await coordinatorChecks(identity.coordinator)),
  ];
}

export const workerDoctor: Command = {
  name: "worker doctor",
  summary: "check that this machine can run jobs as a worker, with a fix for each thing that is missing",
  details: "Run it under the worker's account. It changes nothing and does not disturb a running worker.",
  async run(context) {
    const checks = await workerChecks(context.paths.home);
    const failed = checks.some(({ status }) => status === "fail");
    if (context.json) printJson(context, { ok: !failed, checks });
    else printChecks(context, checks);
    return failed ? EXIT.failure : EXIT.ok;
  },
};
