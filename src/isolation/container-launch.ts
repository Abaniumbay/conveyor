// The container launch of a native script step as data. A launch specification keeps each concern in its own
// field (mounts, network, environment, user), so a feature that extends the launch adds to the specification
// and never edits an argument list; `renderContainerArgv` is the one place that turns it into engine arguments.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, watch, type FSWatcher } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import type { ProcessLimitWatch } from "../execution/types";
import { log } from "../log/logger";
import type { ContainerEngine } from "./image-preparation";
import { PROXY_VARIABLES } from "./sandbox";

/** The fixed container path of the working folder; it is also the working directory. */
export const CONTAINER_WORKSPACE = "/workspace";

export interface ContainerMount {
  /** Absolute host path: a directory or an exact file. */
  source: string;
  /** Absolute container path. */
  target: string;
  readOnly: boolean;
}

/** A named volume of the engine (not a host path), mounted writable. */
export interface ContainerVolume {
  /** The volume's name; the engine creates it on first use. */
  volume: string;
  /** Absolute container path. */
  target: string;
}

/**
 * The container's network. `none` is the default; `container` joins the network namespace of another container of
 * the run (the run network's holder). A container never joins the host network.
 */
export type ContainerNetwork = { mode: "none" } | { mode: "named"; name: string } | { mode: "container"; name: string } | { mode: "pod" };

export interface ContainerLaunchSpec {
  engine: ContainerEngine;
  /** The engine's OCI runtime (`--runtime`); absent leaves the engine's default. */
  ociRuntime?: string | undefined;
  /** The container's name: how it is stopped and removed. */
  name: string;
  /** The Podman pod the container runs in; the pod brings no network of its own (see `createPod`). */
  pod?: string | undefined;
  /** Podman writes the container's id to this file when it creates the container: the memory watch finds the container's cgroup by it, long before the engine could be asked. */
  cidfile?: string | undefined;
  /** Podman writes the process id of the container's init to this file when it creates the container, before the command runs: the memory watch reads the container's cgroup from it at once, with no search. */
  pidfile?: string | undefined;
  /** Who started it: a worker finds the containers its last process left behind by this. */
  owner?: string | undefined;
  image: string;
  /** The platform of the prepared image: the engine never selects or pulls another variant at launch. */
  platform: string;
  /** The container working directory. */
  workdir: string;
  mounts: readonly (ContainerMount | ContainerVolume)[];
  network: ContainerNetwork;
  /** Exactly the variables the process starts with. They reach the engine through `environmentFile`, never its arguments. */
  environment: Readonly<Record<string, string>>;
  /** The private host file holding `renderEnvironmentFile(environment)`. */
  environmentFile: string;
  /** The service user: the process never runs as root. */
  user: { uid: number; gid: number };
  /** What the container gets at most: bytes of memory and CPUs. */
  resources?: { memory?: number | undefined; cpus?: number | undefined } | undefined;
  /**
   * A dedicated host folder (Podman only) that the container writes its own `memory.events` to when its command ends, so a kill for memory
   * is known even when `--rm` has removed the container's cgroup before the host could read it. Nothing else of the run is in it.
   */
  memoryCapture?: string | undefined;
  /** The interpreter and its arguments, then the script's container path; resolved inside the image. */
  command: readonly string[];
}

/** Where the capture folder is mounted in the container. */
export const MEMORY_CAPTURE_TARGET = "/conveyor/memory-capture";
/** The name of the capture file in the capture folder. */
export const MEMORY_CAPTURE_FILE = "memory.events";
/** Where a container sees its own memory accounting. */
export const MEMORY_EVENTS_SOURCE = "/sys/fs/cgroup/memory.events";
/** The name of the file the highest memory use of the container is captured to, and where the container sees it. */
export const MEMORY_PEAK_FILE = "memory.peak";
export const MEMORY_PEAK_SOURCE = "/sys/fs/cgroup/memory.peak";

/**
 * The command a Podman container runs so that its own memory events are copied to `file` once `command` ended, whatever its exit: `/bin/sh` runs
 * the command with its stdin, forwards the signals it gets, and ends with the command's own exit code. Only `sh` built-ins are used, the
 * command stays separate words of the argument list, and a copy that fails changes nothing (the wrapper prints nothing of its own).
 */
export function memoryCaptureCommand(command: readonly string[], file: string, source: string = MEMORY_EVENTS_SOURCE, peakFile: string = `${file.replace(/[^/]*$/, "")}${MEMORY_PEAK_FILE}`, peakSource: string = MEMORY_PEAK_SOURCE): string[] {
  for (const entry of [file, source, peakFile, peakSource]) {
    if (!/^[A-Za-z0-9_.\/-]+$/.test(entry)) throw new Error(`the memory capture path cannot be passed to a shell: ${entry}`);
  }
  // The command runs in the background so the wrapper can trap signals while it waits; stdin is moved to fd 3 first because a background
  // command otherwise gets /dev/null. A shell starts a background command with INT and QUIT ignored, and nothing built in undoes that,
  // so those two reach the command as TERM, which ends it as well. The script is one line: a line break in an argument would not survive every tool that lists a command line.
  const script = [
    "exec 3<&0",
    '( exec "$@" ) <&3 3<&- & pid=$!',
    "exec 3<&-",
    ...[["TERM", "TERM"], ["INT", "TERM"], ["QUIT", "TERM"], ["HUP", "HUP"]].map(([received, sent]) => `trap 'kill -s ${sent} "$pid" 2>/dev/null' ${received}`),
    'wait "$pid" 2>/dev/null; code=$?',
    'while kill -0 "$pid" 2>/dev/null; do wait "$pid" 2>/dev/null; code=$?; done',
    ...[[source, file], [peakSource, peakFile]].map(([from, to]) => `( while IFS= read -r line || [ -n "$line" ]; do printf '%s\\n' "$line"; done < '${from}' > '${to}' ) 2>/dev/null`),
    'exit "$code"',
  ].join("; ");
  return [SHELL, "-c", script, "sh", ...command];
}

/** The shell the wrapper runs in, by its path: the container's own PATH may name none of the image's folders. */
const SHELL = "/bin/sh";

/** The most of the capture file that is read: a real `memory.events` is a few hundred bytes. */
const CAPTURE_LIMIT = 4096;

/** The text of the capture file in `folder`, or null when there is none, it is not a small regular file of that folder, or it cannot be read. Never follows a link. */
export function readMemoryCapture(folder: string, file: string = MEMORY_CAPTURE_FILE): string | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path.join(folder, file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > CAPTURE_LIMIT) return null;
    const buffer = Buffer.alloc(stat.size);
    const length = readSync(descriptor, buffer, 0, stat.size, 0);
    return buffer.toString("utf8", 0, length);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export const OWNER_LABEL = "conveyor.owner";

function mountArgument(mount: ContainerMount | ContainerVolume): string {
  if ("volume" in mount) {
    for (const part of [mount.volume, mount.target]) {
      if (part.includes(":") || part.includes(",") || part.includes("\n")) throw new Error(`container mount path cannot contain ':' or ',': ${part}`);
    }
    return `${mount.volume}:${mount.target}`;
  }
  for (const part of [mount.source, mount.target]) {
    if (part.includes(":") || part.includes(",") || part.includes("\n")) throw new Error(`container mount path cannot contain ':' or ',': ${part}`);
  }
  return `${mount.source}:${mount.target}${mount.readOnly ? ":ro" : ""}`;
}

export function networkArguments(network: ContainerNetwork): string[] {
  if (network.mode === "pod") return [];
  return ["--network", network.mode === "none" ? "none" : network.mode === "container" ? `container:${network.name}` : network.name];
}

/** Refuses a service that runs as root: the container would run as root or own the working folder as root. */
export function assertServiceUser(user: { uid: number; gid: number }): void {
  if (user.uid === 0) throw new Error("the service runs as root: a container step needs a non-root service user so that the script never runs as root");
}

/**
 * The environment as an engine `--env-file`: one `NAME=value` per line. Values stay out of the engine's
 * arguments, which any user of the host can read. A name or value the file cannot carry is refused.
 */
export function renderEnvironmentFile(environment: Readonly<Record<string, string>>): string {
  return Object.entries(environment).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`environment variable name cannot be passed to a container: ${name}`);
    if (/[\n\r\0]/.test(value)) throw new Error(`environment variable ${name} contains a line break or NUL and cannot be passed to a container`);
    return `${name}=${value}\n`;
  }).join("");
}

/** Docker's client injects the proxy variables of its own configuration unless the variable is set; set the unconfigured ones empty. */
export function withoutInheritedProxies(engine: ContainerEngine, environment: Readonly<Record<string, string>>): Record<string, string> {
  if (engine !== "docker") return { ...environment };
  return { ...Object.fromEntries(PROXY_VARIABLES.map((name) => [name, ""])), ...environment };
}

/** Podman's files for the container's id and the pid of its init process, which the memory watch finds the container by. */
function podmanFileArguments(spec: ContainerLaunchSpec): string[] {
  if (spec.engine !== "podman") return [];
  return [...(spec.cidfile ? ["--cidfile", spec.cidfile] : []), ...(spec.pidfile ? ["--pidfile", spec.pidfile] : [])];
}

/** The engine's arguments (without the executable) that start the container, stdin attached, removed on exit, with an init process as PID 1 that reaps orphans. */
export function renderContainerArgv(spec: ContainerLaunchSpec): string[] {
  assertServiceUser(spec.user);
  const global = spec.engine === "podman" && spec.ociRuntime ? ["--runtime", spec.ociRuntime] : [];
  const runtime = spec.engine === "docker" && spec.ociRuntime ? ["--runtime", spec.ociRuntime] : [];
  // Rootless Podman maps the service uid to root in the container unless told to keep it; Docker takes the uid as given.
  // Podman 4 accepts the user namespace only on the pod (see `createPod`), so a container that joins one leaves it out.
  const userns = spec.engine === "podman" ? [...(spec.pod ? [] : ["--userns=keep-id"]), "--http-proxy=false"] : [];
  const capture = spec.engine === "podman" && spec.memoryCapture !== undefined;
  const mounts = capture ? [...spec.mounts, { source: spec.memoryCapture!, target: MEMORY_CAPTURE_TARGET, readOnly: false }] : spec.mounts;
  return [
    ...global,
    "run", "--rm", "--interactive", "--init", "--name", spec.name, ...podmanFileArguments(spec), ...(spec.pod ? ["--pod", spec.pod] : []), ...(spec.owner ? ["--label", `${OWNER_LABEL}=${spec.owner}`] : []),
    ...runtime,
    ...userns, "--user", `${spec.user.uid}:${spec.user.gid}`,
    "--security-opt", "no-new-privileges",
    // Without a swap limit of its own the container gets as much swap again.
    ...(spec.resources?.memory === undefined ? [] : ["--memory", `${spec.resources.memory}b`, "--memory-swap", `${spec.resources.memory}b`]),
    ...(spec.resources?.cpus === undefined ? [] : ["--cpus", String(spec.resources.cpus)]),
    // Preparation is the only pull: the launch needs the host-platform image to be local already.
    "--platform", spec.platform, "--pull", "never",
    // The image's entrypoint would receive the command as arguments; the command is what runs.
    "--entrypoint", "",
    ...networkArguments(spec.network),
    "--workdir", spec.workdir,
    ...mounts.flatMap((mount) => ["--volume", mountArgument(mount)]),
    "--env-file", spec.environmentFile,
    spec.image,
    ...(capture ? memoryCaptureCommand(spec.command, `${MEMORY_CAPTURE_TARGET}/${MEMORY_CAPTURE_FILE}`) : spec.command),
  ];
}

/** The engine's arguments that force-remove a container by name, whether it still runs or not. */
export function removeContainerArgv(engine: ContainerEngine, name: string): string[] {
  // Podman first asks the container to stop and waits ten seconds. Its command already had its grace period, so it is killed at once, as Docker does.
  return ["rm", "--force", ...(engine === "podman" ? ["--time", "0"] : []), name];
}

export async function runEngine(executable: string, args: string[], env: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const child = Bun.spawn([executable, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // A hung client may leave grandchildren holding its pipes: the bound must not wait for them.
  const hung = new Promise<null>((resolve) => { timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, timeoutMs); });
  // An interrupted caller does not wait for the client: it is killed and the call ends as a timeout does.
  const stop = () => { child.kill("SIGKILL"); clearTimeout(timer); aborted(); };
  let aborted = () => {};
  const interrupted = new Promise<null>((resolve) => { aborted = () => resolve(null); });
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  try {
    const result = await Promise.race([finished, hung, interrupted]);
    return result === null ? { code: null, stdout: "", stderr: "", timedOut: true } : { code: result[2], stdout: result[0], stderr: result[1], timedOut: false };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Why a Docker daemon does not map `--user <uid>:<gid>` to the same host ids, or null when it does. `securityOptions` is
 * the JSON of `docker info --format "{{json .SecurityOptions}}"`. Rootless Docker and Docker with user-namespace remapping
 * map the ids elsewhere: the workspace would be unwritable or owned by another id. A run and `conveyor doctor` both ask
 * here, so doctor never approves a daemon a run refuses.
 */
export function dockerIdentityProblem(securityOptions: string): string | null {
  let options: unknown;
  try {
    options = JSON.parse(securityOptions);
  } catch {
    options = null;
  }
  if (!Array.isArray(options)) return "docker did not report its security options, so its user mapping is unknown";
  // The name is the entry's first field, never text inside another option's value (such as a seccomp profile's path).
  const remapped = options.some((option) => typeof option === "string" && ["name=rootless", "name=userns"].includes(option.split(",")[0] ?? ""));
  return remapped ? "docker runs rootless or with user-namespace remapping, which maps the service user to another host id" : null;
}

/** The operator's way out of a `dockerIdentityProblem`. */
export const DOCKER_IDENTITY_FIX = "use a Docker daemon without remapping or rootless Podman";

/** Throws unless the daemon gives the service user's ids to a container's files (see `dockerIdentityProblem`). */
export async function assertDockerIdentityMapped(executable: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  const info = await runEngine(executable, ["info", "--format", "{{json .SecurityOptions}}"], env, timeoutMs);
  if (info.code !== 0) throw new Error(`docker could not report its configuration${info.timedOut ? ` within ${timeoutMs}ms` : ""}${info.stderr.trim() ? `: ${info.stderr.trim()}` : ""}`);
  const problem = dockerIdentityProblem(info.stdout);
  if (problem !== null) throw new Error(`${problem}: ${DOCKER_IDENTITY_FIX}`);
}

const ABSENT = /no such (container|object)|no container with (name or )?id/i;

/** Removes the container by name and confirms it: an already removed container is fine, a failed or hung removal throws. */
export async function removeContainer(engine: ContainerEngine, executable: string, name: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  let last = "";
  let hung = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await Bun.sleep(100);
    const removed = await runEngine(executable, removeContainerArgv(engine, name), env, timeoutMs);
    if (removed.code === 0 || (removed.code !== null && ABSENT.test(removed.stderr))) return;
    hung = removed.timedOut;
    last = removed.timedOut ? `no answer within ${timeoutMs}ms` : removed.stderr.trim() || `exit ${removed.code}`;
  }
  // A removal that never answers may have done its work: only the engine saying the container is absent proves it.
  if (hung) {
    const found = await runEngine(executable, ["inspect", "--type", "container", name], env, timeoutMs);
    if (found.code !== null && found.code !== 0 && ABSENT.test(found.stderr)) return;
  }
  throw new Error(`container ${name} could not be removed: ${last}`);
}

const ABSENT_POD = /no such pod|no pod with (name or )?id/i;

/** How the name of a run's pod starts. */
export const POD_PREFIX = "conveyor-pod-";

/** The name of the pod of one run: the run's key and a suffix that tells two starts of it apart. */
export const podName = (key: string, suffix: string): string => `${POD_PREFIX}${key}-${suffix}`;

/** The part of a worker job's id that its pod name carries. */
export const jobPodKey = (job: string): string => createHash("sha256").update(job).digest("hex").slice(0, 12);

/**
 * Creates the pod a run's containers live in. By default it shares no namespace, so it has no network of its own: each
 * container of it still chooses its own network (none, or the run network's holder). With `sharedNetwork` its members
 * share one network namespace that has loopback and nothing else, and none of them names a network. The pod keeps the
 * service user's ids (`--userns=keep-id`) for all of its members: Podman 4 refuses the option on a container that joins a pod.
 * The pod carries it in an infra container (`--infra=true`): a pod that shares nothing has none unless asked for, and then
 * its members would get the default user namespace and could not write the working folder.
 */
export async function createPod(executable: string, name: string, owner: string | undefined, env: Record<string, string>, timeoutMs: number, sharedNetwork = false): Promise<void> {
  const share = sharedNetwork ? ["--share", "net", "--network", "none"] : ["--share", "none"];
  const created = await runEngine(executable, ["pod", "create", "--name", name, "--userns=keep-id", "--infra=true", ...(owner ? ["--label", `${OWNER_LABEL}=${owner}`] : []), ...share], env, timeoutMs);
  if (created.code !== 0) throw new Error(`pod ${name} could not be created${created.timedOut ? ` within ${timeoutMs}ms` : ""}: ${created.stderr.trim() || `exit ${created.code}`}`);
}

/** Removes the pod with its containers and confirms it: an already removed pod is fine, a failed or hung removal throws. */
export async function removePod(executable: string, name: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await Bun.sleep(100);
    // As for a container: its command already had its grace period.
    const removed = await runEngine(executable, ["pod", "rm", "--force", "--time", "0", name], env, timeoutMs);
    if (removed.code === 0 || (removed.code !== null && ABSENT_POD.test(removed.stderr))) return;
    last = removed.timedOut ? `no answer within ${timeoutMs}ms` : removed.stderr.trim() || `exit ${removed.code}`;
  }
  throw new Error(`pod ${name} could not be removed: ${last}`);
}

/** How the name of a container that only holds a network for others starts. */
export const NETWORK_HOLDER_PREFIX = "conveyor-net-";

/** Removes every Podman pod and container of an owner, running or not: what a process that died left behind. */
export async function removeOwnedContainers(executable: string, owner: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  const pods = await runEngine(executable, ["pod", "ps", "--filter", `label=${OWNER_LABEL}=${owner}`, "--format", "{{.Name}}"], env, timeoutMs);
  if (pods.code !== 0) throw new Error(`the pods of an earlier process could not be listed${pods.timedOut ? ` within ${timeoutMs}ms` : ""}: ${pods.stderr.trim() || `exit ${pods.code}`}`);
  // A pod takes its containers with it, and before the holder whose network they use.
  for (const name of pods.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) await removePod(executable, name, env, timeoutMs);
  const listed = await runEngine(executable, ["ps", "--all", "--filter", `label=${OWNER_LABEL}=${owner}`, "--format", "{{.Names}}"], env, timeoutMs);
  if (listed.code !== 0) throw new Error(`the containers of an earlier process could not be listed${listed.timedOut ? ` within ${timeoutMs}ms` : ""}: ${listed.stderr.trim() || `exit ${listed.code}`}`);
  const names = listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  // Podman refuses to remove a container while others use its network, so those go first.
  const holds = (name: string) => name.startsWith(NETWORK_HOLDER_PREFIX);
  for (const name of [...names.filter((name) => !holds(name)), ...names.filter(holds)]) await removeContainer("podman", executable, name, env, timeoutMs);
}

/** Where the kernel mounts the control groups; the engine reports a container's cgroup relative to it. */
const CGROUP_ROOT = "/sys/fs/cgroup";
const FIND_MS = 5;
const INSPECT_MS = 5_000;
const ASK_MS = 100;
const SEARCH_DEPTH = 8;
const SEARCH_LIMIT = 4_000;
/** Where the last container's cgroup was found: the next one is most likely beside it. */
let lastParent: string | null = null;

/** The cgroup folder of a Podman container by its id (`libpod-<id>.scope` under systemd, `libpod-<id>` otherwise), or null while it does not exist. */
async function findContainerCgroup(id: string): Promise<string | null> {
  const names = new Set([`libpod-${id}.scope`, `libpod-${id}`]);
  if (lastParent !== null) {
    for (const name of names) {
      const folder = path.join(lastParent, name);
      if (await readFile(path.join(folder, "memory.events")).then(() => true, () => false)) return folder;
    }
  }
  let visited = 0;
  let level = [CGROUP_ROOT];
  for (let depth = 0; depth < SEARCH_DEPTH && level.length > 0 && visited < SEARCH_LIMIT; depth++) {
    const next: string[] = [];
    for (const folder of level) {
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        visited++;
        if (names.has(entry.name)) {
          lastParent = folder;
          return path.join(folder, entry.name);
        }
        next.push(path.join(folder, entry.name));
      }
    }
    level = next;
  }
  return null;
}

/**
 * The cgroup folder of a Podman container from the process id Podman wrote to its pidfile (`--pidfile`), or null while there is
 * none: the engine writes it when it creates the container, before the command runs, so the cgroup is known before any kill and
 * needs no search of the cgroup tree. The folder is the nearest one, from the init's own cgroup up, that is named for the id.
 * Synchronous: it runs in a file system notification, where a hop to another thread could come after the container is gone.
 */
function cgroupOfPid(pidfile: string, id: string): string | null {
  const read = (file: string): string => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return "";
    }
  };
  const pid = read(pidfile).trim();
  if (!/^[1-9][0-9]*$/.test(pid)) return null;
  return containerCgroupFolder(read(`/proc/${pid}/cgroup`), id);
}

/** The container's cgroup folder from the text of a process's `/proc/<pid>/cgroup`: the nearest folder, from the process's own up, that is named for the container's id; null when none is. */
export function containerCgroupFolder(procCgroup: string, id: string): string | null {
  const line = (procCgroup.split("\n").find((entry) => entry.startsWith("0::")) ?? "").slice(3);
  const names = new Set([`libpod-${id}.scope`, `libpod-${id}`]);
  const parts = line.split("/").filter(Boolean);
  for (let length = parts.length; length > 0; length--) {
    if (names.has(parts[length - 1]!)) return path.join(CGROUP_ROOT, ...parts.slice(0, length));
  }
  return null;
}

/** Whether a cgroup's `memory.events` says the cgroup itself reached its limit (`oom`) and the kernel then killed a process of it (`oom_kill`); a kill by an OOM of the host or an ancestor does not count. */
export const killedForOwnLimit = (events: string): boolean => Number(/^oom (\d+)$/m.exec(events)?.[1] ?? 0) > 0 && Number(/^oom_kill (\d+)$/m.exec(events)?.[1] ?? 0) > 0;

/**
 * Whether the captured events and the highest memory use say the container reached its memory limit. A container's own view of its cgroup
 * is a child of the cgroup that carries the limit (`libpod-<id>.scope/container`), so a kill for that limit shows there as `oom_kill` with
 * `oom 0`: it counts when the container's highest use reached 90% of the limit, which a kill of the host's own memory pressure would not.
 */
export function killedAtLimit(events: string, peak: string | null, limit: number | undefined): boolean {
  if (killedForOwnLimit(events)) return true;
  if (peak === null || limit === undefined || !(limit > 0)) return false;
  const used = /^\d+$/.test(peak.trim()) ? Number(peak.trim()) : 0;
  return Number(/^oom_kill (\d+)$/m.exec(events)?.[1] ?? 0) > 0 && used >= limit * 0.9;
}

/** Where a watch looks for the container beside its name: the engine's id and pid files, the folder the container copies its memory events to, and its memory limit. */
export interface ProcessLimitSources { cidfile?: string | undefined; pidfile?: string | undefined; captureFolder?: string | undefined; memoryLimit?: number | undefined }

/**
 * Watches a Podman container's own kernel accounting: the forks its pids controller rejected (`pids.events`, `max N`, against
 * the limit in `pids.max`) and the processes its memory controller killed because the container reached its own limit
 * (`memory.events`, `oom` and `oom_kill`). `--rm` removes the container and its cgroup the moment the command ends, so they are
 * sampled while it runs, on every change the kernel reports of the memory events, and once more when the watch is finished. The
 * container's cgroup is found from `pidfile` (the init's own cgroup, written when the engine creates the container, so before the command
 * runs), else by its id from `cidfile` (a file system search) and by asking the engine; a container that ends before either found it is not seen. A watch never fails the run.
 */
export function watchProcessLimit(engine: ContainerEngine, executable: string, name: string, env: Record<string, string>, sources: ProcessLimitSources = {}): ProcessLimitWatch {
  const { cidfile, pidfile, captureFolder, memoryLimit } = sources;
  const stopped = new AbortController();
  let folder: string | null = null;
  let scope: string | null = null;
  let limit: number | null = null;
  let rejected = false;
  let killed = false;
  /** Whether the memory events of the container could be read even once: a watch that never read them cannot have seen a kill. */
  let read = false;
  const watchers: FSWatcher[] = [];
  const sample = async (): Promise<void> => {
    const memoryFolders = [...new Set([folder, scope].filter((entry): entry is string => entry !== null))];
    const [events, max, ...memory] = await Promise.all([
      folder === null ? null : readFile(path.join(folder, "pids.events"), "utf8").catch(() => null),
      folder === null ? null : readFile(path.join(folder, "pids.max"), "utf8").catch(() => null),
      ...memoryFolders.map((entry) => readFile(path.join(entry, "memory.events"), "utf8").catch(() => null)),
    ]);
    // The limit is kept from the last time it could be read.
    const value = max === null ? NaN : Number(max.trim());
    if (Number.isInteger(value) && value > 0) limit = value;
    const count = events === null ? 0 : Number(/^max (\d+)$/m.exec(events)?.[1] ?? 0);
    if (count > 0) rejected = true;
    if (memory.some((text) => text !== null)) read = true;
    if (memory.some((text) => text !== null && killedForOwnLimit(text))) killed = true;
  };
  const readMemoryNow = (): void => {
    for (const entry of new Set([folder, scope])) {
      if (entry === null) continue;
      try {
        const events = readFileSync(path.join(entry, "memory.events"), "utf8");
        read = true;
        if (killedForOwnLimit(events)) killed = true;
      } catch {
        // The cgroup is gone or not readable: the samples of the loop decide.
      }
    }
  };
  // The kernel reports a change of the memory events at once, so a kill right before the container ends is still read.
  const follow = (cgroup: string): void => {
    try {
      // Read in the callback itself, without a hop to another thread: the cgroup may be gone a moment later.
      const watcher = watch(path.join(cgroup, "memory.events"), () => { readMemoryNow(); void sample().catch(() => undefined); });
      watcher.on("error", () => undefined);
      watchers.push(watcher);
    } catch {
      // The sampling goes on without it.
    }
  };
  let asking = false;
  let askedAt = 0;
  const ask = async (): Promise<void> => {
    asking = true;
    askedAt = Date.now();
    try {
      const found = await runEngine(executable, ["inspect", "--type", "container", "--format", "{{.State.CgroupPath}}", name], env, INSPECT_MS, stopped.signal);
      const cgroup = found.code === 0 ? found.stdout.trim() : "";
      if (cgroup && folder === null) {
        folder = path.join(CGROUP_ROOT, cgroup);
        follow(folder);
      }
    } finally {
      asking = false;
    }
  };
  /** The container's cgroup from its id file and its pidfile, with no wait: false while either is not written yet. */
  const discover = (): boolean => {
    if (scope !== null) return true;
    if (cidfile === undefined || pidfile === undefined) return false;
    let id = "";
    try {
      id = readFileSync(cidfile, "utf8").trim();
    } catch {
      return false;
    }
    if (!/^[0-9a-f]{12,}$/.test(id)) return false;
    scope = cgroupOfPid(pidfile, id);
    if (scope === null) return false;
    follow(scope);
    readMemoryNow();
    return true;
  };
  const find = async (): Promise<void> => {
    if (discover()) return;
    const id = cidfile === undefined ? "" : (await readFile(cidfile, "utf8").catch(() => "")).trim();
    if (!/^[0-9a-f]{12,}$/.test(id)) return;
    // The pidfile names the cgroup at once; the search of the tree is for an engine that wrote none.
    scope = await findContainerCgroup(id);
    if (scope !== null) {
      follow(scope);
      readMemoryNow();
    }
  };
  // The engine writes the id and the pid files a moment before the command runs, which can end within milliseconds: the folder that
  // holds them is watched, so the cgroup is found and followed in the notification of the file itself, not at the next turn of a loop.
  if (engine === "podman" && (pidfile ?? cidfile) !== undefined) {
    try {
      const folder = watch(path.dirname((pidfile ?? cidfile)!), () => { if (scope === null) discover(); });
      folder.on("error", () => undefined);
      watchers.push(folder);
    } catch {
      // The loop finds the cgroup without it.
    }
    discover();
  }
  const watching = engine !== "podman" ? Promise.resolve() : (async () => {
    while (!stopped.signal.aborted) {
      if (scope === null && cidfile !== undefined) await find();
      if (folder === null && !asking && Date.now() - askedAt >= ASK_MS) void ask().catch(() => undefined);
      await sample();
      // The container's cgroup goes with the container, a few milliseconds after a command that ends right after its kill: the sampling is as tight as the search.
      await Bun.sleep(FIND_MS);
    }
  })().catch(() => undefined);
  return {
    async finish() {
      stopped.abort();
      await watching;
      for (const watcher of watchers) watcher.close();
      await sample().catch(() => undefined);
      // The container wrote its own events when its command ended, before the engine removed it: the kill is in that file even when the cgroup never was read.
      const captured = engine === "podman" && captureFolder !== undefined ? readMemoryCapture(captureFolder) : null;
      if (captured !== null) {
        read = true;
        if (killedAtLimit(captured, readMemoryCapture(captureFolder!, MEMORY_PEAK_FILE), memoryLimit)) killed = true;
      }
      if (engine === "podman" && !read) log.warn("The memory watch of a container never read its memory events, so a kill for memory would not have been seen", { container: name, cgroupFound: scope !== null || folder !== null });
      return rejected ? limit : null;
    },
    get killedForMemory() {
      return killed;
    },
  };
}
