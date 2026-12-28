import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { BRIDGE_READY } from "../../src/isolation/bridge";
import { hostPlatform } from "../../src/isolation/image-preparation";

/** The parts of the program that need nothing from the test: which commands fail, pods, and the lists of images and volumes. */
const FAILING = `// Commands made to fail: { "<command words>": { code, message, times } }; times counts the failures, absent fails every time.
if (existsSync(directory + "/failing.json")) {
  const failing = JSON.parse(readFileSync(directory + "/failing.json", "utf8"));
  for (const [key, failure] of Object.entries(failing)) {
    const words = key.split(" ");
    const matches = key === "pull " + argv.at(-1) ? command === "pull" : key === "run --pod" ? command === "run" && rest.includes("--pod") && argv.some((word) => word.startsWith("conveyor-script-") || word.startsWith("conveyor-agent-") || word.startsWith("conveyor-doctor-")) : key === "run --pod service" ? command === "run" && rest.includes("--pod") && argv.some((word) => word.startsWith("conveyor-service-")) : key === "run holder" ? command === "run" && argv.some((word) => word.startsWith("conveyor-net-")) : argv.slice(0, words.length).join(" ") === key;
    if (!matches) continue;
    if (failure.times !== undefined && failure.failed >= failure.times) continue;
    failure.failed = (failure.failed ?? 0) + 1;
    writeFileSync(directory + "/failing.json", JSON.stringify(failing));
    if (failure.hangs) {
      // A client that never answers has already made its container: it is in its pod when the wait ends.
      const at = argv.indexOf("--name");
      if (command === "run" && at >= 0) writeFileSync(directory + "/containers/" + argv[at + 1], JSON.stringify({ pid: null, owner: null, network: null, pod: rest.includes("--pod") ? rest[rest.indexOf("--pod") + 1] : null, mounts: [] }));
      await new Promise<never>(() => setInterval(() => {}, 1 << 30));
    }
    console.error("Error: " + failure.message);
    process.exit(failure.code);
  }
}
`;
const PODS = `if (command === "pod") {
  const [action] = rest;
  const name = rest.at(-1);
  if (action === "create") {
    const flags = {};
    // A flag is \`--flag value\` or the single token \`--flag=value\`.
    for (let at = 1; at < rest.length; at += 1) { if (rest[at].includes("=")) (flags[rest[at].split("=")[0]] ??= []).push(rest[at].slice(rest[at].indexOf("=") + 1)); else { (flags[rest[at]] ??= []).push(rest[at + 1]); at += 1; } }
    if (existsSync(pods + flags["--name"][0])) { console.error("Error: the pod name " + flags["--name"][0] + " is already in use"); process.exit(125); }
    writeFileSync(pods + flags["--name"][0], JSON.stringify({ owner: flags["--label"]?.[0].split("=")[1] ?? null }));
    console.log(flags["--name"][0]);
    process.exit(0);
  }
  if (action === "exists") process.exit(existsSync(pods + name) ? 0 : 1);
  if (action === "ps") {
    const owner = rest[rest.indexOf("--filter") + 1].split("=").at(-1);
    for (const pod of readdirSync(pods).sort()) if (read(pods + pod).owner === owner) console.log(pod);
    process.exit(0);
  }
  if (action === "rm") {
    if (!existsSync(pods + name)) { console.error("Error: no such pod " + name); process.exit(1); }
    if (!rest.includes("--time")) await new Promise(() => setInterval(() => {}, 1 << 30));
    // The pod takes its containers with it.
    for (const member of readdirSync(containers)) if (read(containers + member).pod === name) { killed(containers + member); rmSync(containers + member, { force: true }); }
    rmSync(pods + name, { force: true });
    process.exit(0);
  }
  process.exit(2);
}
`;
const PULLS = `// A pull that selects another image than the one kept: it replaces the id of the kept image of its reference.
if (command === "pull" && kept && existsSync(directory + "/pulls.json")) {
  const selected = JSON.parse(readFileSync(directory + "/pulls.json", "utf8"))[rest.at(-1)];
  if (selected) writeFileSync(directory + "/kept.json", JSON.stringify({ ...kept, image: kept.image.map((entry) => (entry.name === rest.at(-1) ? { ...entry, Id: selected } : entry)) }));
}
`;
const KEPT = `// What the engine keeps, by kind and name; without a list, every image exists.
const kept = existsSync(directory + "/kept.json") ? JSON.parse(readFileSync(directory + "/kept.json", "utf8")) : null;
if ((command === "image" || command === "volume") && kept) {
  const name = rest.at(-1);
  if (kept.broken) process.exit(125);
  const found = kept[command].find((entry) => entry.Id === name || entry.name === name);
  if (rest[0] === "exists") process.exit(found ? 0 : 1);
  if (!found) { console.error("Error: no such " + command); process.exit(1); }
  if (rest[0] === "rm") {
    if (found.busy) { console.error("Error: in use"); process.exit(2); }
    writeFileSync(directory + "/kept.json", JSON.stringify({ ...kept, [command]: kept[command].filter((entry) => entry !== found) }));
    process.exit(0);
  }
  console.log(rest[rest.indexOf("--format") + 1].replace(/{{\\.(\\w+)}}/g, (_, field) => found[field]));
  process.exit(0);
}
`;
/** The variables a run is given: recorded as they are, then with the mounts' paths put in place. */
const ENVIRONMENT = `const variables = readFileSync(flags["--env-file"][0], "utf8");
appendFileSync(directory + "/environments.log", JSON.stringify([name, variables]) + "\\n");
const env = Object.fromEntries(variables.split("\\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), here(line.slice(line.indexOf("=") + 1))]));
`;

/**
 * The control group of a run container: a folder of the fake's own that holds the kernel's `pids.events` and `pids.max`, which
 * `inspect` reports relative to the cgroup root as the engine does. Only a run container has one, and only while `reachesProcessLimit` is set.
 */
/** Recorded before the command starts: a container that was removed meanwhile never runs it. */
const CREATED = `register(null);
`;

const CGROUPS = `if (command === "inspect") {
  const container = rest.at(-1);
  if (!existsSync(containers + container) || !existsSync(directory + "/cgroups/" + container)) { console.error("Error: no such container " + container); process.exit(125); }
  writeFileSync(directory + "/cgroups/" + container + "/inspected", "");
  console.log(relative("/sys/fs/cgroup", directory + "/cgroups/" + container));
  process.exit(0);
}
`;

const CGROUP_SETUP = `// A run container of a test that made it reach its process limit: its cgroup holds the kernel's count of rejected forks.
const cgroup = directory + "/cgroups/" + name;
const isRun = name.startsWith("conveyor-agent-") || name.startsWith("conveyor-script-");
const pids = isRun && existsSync(directory + "/pids.json") ? read(directory + "/pids.json") : null;
// A run container of a test that made the kernel kill processes of it for memory (every one, or those whose name, arguments or environment contain each of \`only\`): when its command ends it writes the fixed record text into its capture folder, as the wrapper does, and the engine's monitor writes an empty \`oom\` file into its own working directory.
const memory = isRun && existsSync(directory + "/memory.json") && read(directory + "/memory.json").only.every((part) => [name, ...argv, variables].join("\\n").includes(part)) ? read(directory + "/memory.json") : null;
if (pids || (memory && memory.cgroup !== null)) mkdirSync(cgroup, { recursive: true });
if (pids) {
  writeFileSync(cgroup + "/pids.events", "max " + pids.count + "\\n");
  writeFileSync(cgroup + "/pids.max", pids.limit + "\\n");
  // Both files start with an access time older than their modification: the first read by the engine's watcher moves it.
  for (const file of ["pids.events", "pids.max"]) utimesSync(cgroup + "/" + file, new Date(0), new Date());
}
if (memory) {
  // A cgroup that holds its own text, which nothing may read from outside: a kill is known only from the record. It stays, as nothing here decides when a reader looks.
  if (memory.cgroup !== null) writeFileSync(cgroup + "/memory.events", memory.cgroup);
  writeFileSync("oom", "");
}
`;

const CGROUP_TEARDOWN = `const code = await child.exited;
if (memory) {
  const capture = mounts.find(([, target]) => target === "/conveyor/memory-capture");
  if (memory.record && capture) writeFileSync(capture[0] + "/memory.events", memory.record);
  if (memory.peak && capture) writeFileSync(capture[0] + "/memory.peak", memory.peak);
}
if (pids) {
  // The cgroup goes with the container, as with --rm, once the engine's watcher has asked for it and read both files.
  while (!existsSync(cgroup + "/inspected")) await Bun.sleep(20);
  while (["pids.events", "pids.max"].some((file) => statSync(cgroup + "/" + file).atimeMs <= 0)) await Bun.sleep(20);
}
if (pids) rmSync(cgroup, { recursive: true, force: true });
`;

/** The part of the stand-in that runs a command in a container. */
const EXEC_PROGRAM = `if (command === "exec") {
  // \`exec <container> <command>\` runs in a service container, with the environment it was given; \`exec --workdir <folder> <container> <command>\` in a run's.
  const plain = rest[0] !== "--workdir";
  const container = plain ? rest[0] : rest[2];
  const argv = plain ? rest.slice(1) : rest.slice(3);
  if (!existsSync(containers + container)) { console.error("Error: no such container " + container); process.exit(125); }
  const { mounts, environment } = JSON.parse(readFileSync(containers + container, "utf8"));
  const result = Bun.spawnSync(argv, { ...(plain ? {} : { cwd: placed(mounts)(rest[1]) }), ...(environment ? { env: { ...process.env, ...environment } } : {}) });
  console.error(result.stderr.toString());
  process.exit(result.exitCode);
}`;

/** The part of the stand-in that starts a service container. */
const SERVICE_PROGRAM = `if (name.startsWith("conveyor-service-")) {
  // A service: the image's own program, which here listens where the test taught the stand-in that the image does.
  const image = rest[at];
  const environment = Object.fromEntries(readFileSync(flags["--env-file"][0], "utf8").split("\\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  appendFileSync(directory + "/services.log", JSON.stringify({ name, image, environment }) + "\\n");
  const behaviour = existsSync(directory + "/serves.json") ? read(directory + "/serves.json")[image] : undefined;
  let pid = null;
  if (behaviour) {
    const code = 'const { ports, reply } = JSON.parse(process.env.SERVE); for (const port of ports) Bun.listen({ hostname: "127.0.0.1", port, socket: { open(socket) { socket.write(reply); socket.end(); }, data() {} } }); console.log("listening"); setInterval(() => {}, 1 << 30);';
    const listener = Bun.spawn([process.execPath, "-e", code], { env: { ...process.env, SERVE: JSON.stringify(behaviour) }, detached: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    pid = listener.pid;
    for await (const _ of listener.stdout) break;
    listener.unref();
  }
  writeFileSync(containers + name, JSON.stringify({ pid, owner, network, pod, mounts: [], environment }));
  console.log(name);
  process.exit(0);
}`;

/** The doctor's probe of a pod, and what the engine refuses of it. */
const POD_PROBE = `// The doctor's probe of a pod: a container of a root folder that holds one program, which ends at once, so its \`--rm\` leaves nothing.
if (command === "run" && rest.includes("--rootfs")) {
  const pod = rest.includes("--pod") ? rest[rest.indexOf("--pod") + 1] : null;
  if (pod && rest.slice(0, rest.indexOf("--rootfs")).some((word) => word.startsWith("--userns"))) { console.error("Error: --userns and --pod cannot be set together"); process.exit(125); }
  if (pod && !existsSync(pods + pod)) { console.error("Error: no such pod " + pod); process.exit(125); }
  const root = rest[rest.indexOf("--rootfs") + 1];
  const workdir = rest[rest.indexOf("--workdir") + 1];
  if (workdir && !existsSync(root + workdir)) { console.error('Error: workdir "' + workdir + '" does not exist'); process.exit(126); }
  if (!existsSync(root + rest.at(-1))) { console.error("Error: no such program " + rest.at(-1)); process.exit(127); }
  process.exit(0);
}
`;

/** The user namespace rule of a pod's members. */
const POD_USERNS = `// As Podman 4: the user namespace is the pod's, a container that joins a pod may not name one (in any spelling, among the engine's own arguments).
if (flags["--pod"] && rest.slice(0, at).some((word) => word.startsWith("--userns"))) { console.error("Error: --userns and --pod cannot be set together"); process.exit(125); }
`;

/** The network rule of a pod's members. */
const POD_NETWORK = `// As Podman 4.9: a member of a pod may only take the network of a container of the same pod.
if (pod && network?.startsWith("container:")) {
  const other = network.slice("container:".length);
  const record = existsSync(containers + other) ? read(containers + other) : null;
  if (!record || record.pod !== pod) { console.error("Error: dependency container " + other + " is not a member of the pod " + pod); process.exit(125); }
}
`;

/**
 * A stand-in for podman that runs the command on this machine, with the mounts' paths put in place. As with the real
 * one, a container outlives a client that is killed and goes only with `rm`.
 */
const PROGRAM = (directory: string) => `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
const directory = ${JSON.stringify(directory)};
const containers = directory + "/containers/";
const pods = directory + "/pods/";
const argv = process.argv.slice(2);
appendFileSync(directory + "/calls.log", JSON.stringify(argv) + "\\n");
const [command, ...rest] = argv;
${FAILING}
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const killed = (file) => { try { const { pid } = read(file); if (pid) process.kill(-pid, "SIGKILL"); } catch {} };
${PODS}${KEPT}${PULLS}if (command === "image") { console.log(${JSON.stringify(hostPlatform())}); process.exit(0); } if (command === "pull") process.exit(0);
if (command === "--version") { console.log("podman version " + (existsSync(directory + "/version") ? readFileSync(directory + "/version", "utf8").trim() : "5.0.0")); process.exit(0); }
if (command === "info") { console.log(readFileSync(directory + "/info.json", "utf8")); process.exit(0); }
if (command === "ps") {
  const owner = rest[rest.indexOf("--filter") + 1].split("=").at(-1);
  // Oldest first: a container that holds a network comes before those that use it.
  for (const name of readdirSync(containers).sort()) if (JSON.parse(readFileSync(containers + name, "utf8")).owner === owner) console.log(name);
  process.exit(0);
}
if (command === "rm") {
  const file = containers + rest.at(-1);
  if (!existsSync(file)) { console.error("Error: no such container " + rest.at(-1)); process.exit(1); }
  // As the real one: without a time it waits ten seconds for a container that does not stop when asked.
  if (!rest.includes("--time")) await new Promise(() => setInterval(() => {}, 1 << 30));
  const { pid } = JSON.parse(readFileSync(file, "utf8"));
  const uses = (name) => { try { return JSON.parse(readFileSync(containers + name, "utf8")).network === "container:" + rest.at(-1); } catch { return false; } };
  if (readdirSync(containers).some(uses)) { console.error("Error: container " + rest.at(-1) + " has dependent containers which must be removed before it"); process.exit(2); }
  try { if (pid) process.kill(-pid, "SIGKILL"); } catch {}
  rmSync(file, { force: true });
  process.exit(0);
}
const placed = (mounts) => (value) => { const mount = mounts.find(([, target]) => value === target || value.startsWith(target + "/")); return mount ? mount[0] + value.slice(mount[1].length) : value; };
${EXEC_PROGRAM}
${CGROUPS}// The doctor's probe of the init process: a container of an empty root folder is created, not started.
if (command === "create" && rest.includes("--init") && rest.includes("--rootfs")) {
  writeFileSync(containers + rest[rest.indexOf("--name") + 1], JSON.stringify({ pid: null, owner: null, network: null, pod: null, mounts: [] }));
  process.exit(0);
}
${POD_PROBE}if (command !== "run") process.exit(2);
const flags = {}; let at = 0;
for (; rest[at].startsWith("-"); at += 1) {
  if (["--rm", "--interactive", "--detach", "--init"].includes(rest[at]) || rest[at].includes("=")) continue;
  (flags[rest[at]] ??= []).push(rest[at + 1]); at += 1;
}
${POD_USERNS}if (!flags["--name"]) {
  // A command that only looks into the image, which has nothing but what "image-commands" lists.
  const has = existsSync(directory + "/image-commands") ? readFileSync(directory + "/image-commands", "utf8").split("\\n") : [];
  for (const wanted of rest.slice(rest.indexOf("sh", at + 4) + 1)) if (!has.includes(wanted)) console.log(wanted);
  process.exit(0);
}
const name = flags["--name"][0];
const owner = flags["--label"]?.[0].split("=")[1] ?? null;
const network = flags["--network"]?.[0] ?? null;
const pod = flags["--pod"]?.[0] ?? null;
if (pod && !existsSync(pods + pod)) { console.error("Error: no such pod " + pod); process.exit(125); }
${POD_NETWORK}const register = (pid) => writeFileSync(containers + name, JSON.stringify({ pid, owner, network, pod, mounts: (flags["--volume"] ?? []).map((value) => value.split(":")) }));
if (name.startsWith("conveyor-net-")) {
  register(null);
  console.log(${JSON.stringify(BRIDGE_READY)});
  for await (const _ of process.stdin);
  rmSync(containers + name, { force: true });
  process.exit(0);
}
${SERVICE_PROGRAM}
const mounts = flags["--volume"].map((value) => value.split(":")).sort((a, b) => b[1].length - a[1].length);
const here = placed(mounts);
${ENVIRONMENT}${CREATED}const record = JSON.stringify({ pid: 0, owner, network, pod, mounts }).replace("0", "%s");
const start = 'f="$1"; r="$2"; shift 2; [ -e "$f" ] || exit 137; printf "$r" "$$" > "$f"; exec "$@"';
const child = Bun.spawn(["/bin/sh", "-c", start, "sh", containers + name, record, ...rest.slice(at + 1).map(here)], { cwd: here(flags["--workdir"][0]), env: { PATH: process.env.PATH, ...env }, detached: true, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
process.on("SIGTERM", () => child.kill("SIGTERM"));
${CGROUP_SETUP}const relay = async (from, to) => { for await (const chunk of from) await Bun.write(to, chunk); };
void (async () => { for await (const chunk of process.stdin) child.stdin.write(chunk); child.stdin.end(); })().catch(() => {});
await Promise.all([relay(child.stdout, Bun.stdout), relay(child.stderr, Bun.stderr)]);
${CGROUP_TEARDOWN}rmSync(containers + name, { force: true });
process.exit(code);
`;

/** Puts the stand-in first on PATH; the caller restores PATH and removes the directory. */
export async function fakePodman(directory: string) {
  const bin = path.join(directory, "bin");
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(directory, "containers"), { recursive: true });
  await mkdir(path.join(directory, "pods"), { recursive: true });
  const program = path.join(bin, "podman");
  await writeFile(program, PROGRAM(directory));
  await chmod(program, 0o755);
  process.env.PATH = `${bin}:${process.env.PATH}`;
  const keptFile = path.join(directory, "kept.json");
  return {
    /** What the engine keeps from now on; `busy` is used by something else, and a broken engine answers nothing. */
    keeps: (kept: { image: { name: string; Id: string; Size: number; busy?: boolean }[]; volume: { name: string; Mountpoint: string }[]; broken?: boolean }) => writeFile(keptFile, JSON.stringify(kept)),
    /** From now on a pull of `reference` leaves the engine holding the image `Id` under it (what a registry that moved a tag does). */
    pullGives: async (reference: string, Id: string) => {
      const file = path.join(directory, "pulls.json");
      const given = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      await writeFile(file, JSON.stringify({ ...given, [reference]: Id }));
    },
    kept: async () => { const { image, volume } = JSON.parse(await readFile(keptFile, "utf8")) as Record<"image" | "volume", { name: string }[]>; return [...image, ...volume].map(({ name }) => name); },
    /** The commands the image has, beside its shell. */
    imageHas: (...commands: string[]) => writeFile(path.join(directory, "image-commands"), commands.join("\n")),
    /** What the image of a service does here: it listens on `ports` of 127.0.0.1 and answers each connection with `reply`. */
    serves: async (image: string, behaviour: { ports: number[]; reply: string }) => {
      const file = path.join(directory, "serves.json");
      const served = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      await writeFile(file, JSON.stringify({ ...served, [image]: behaviour }));
    },
    /** The services started, with the environment each was given in its environment file. */
    services: async () => (await readFile(path.join(directory, "services.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as { name: string; image: string; environment: Record<string, string> }),
    /** The pods that exist. */
    pods: () => readdir(path.join(directory, "pods")),
    /** The containers that run in a pod. */
    members: async (pod: string) => {
      const found: string[] = [];
      for (const name of await readdir(path.join(directory, "containers"))) if ((JSON.parse(await readFile(path.join(directory, "containers", name), "utf8")) as { pod?: string }).pod === pod) found.push(name);
      return found;
    },
    /** What a process that died left: a pod of an owner, with containers in it. */
    plantPod: async (name: string, owner: string, members: string[] = []) => {
      await writeFile(path.join(directory, "pods", name), JSON.stringify({ owner }));
      for (const member of members) await writeFile(path.join(directory, "containers", member), JSON.stringify({ pid: null, owner, network: null, pod: name }));
    },
    /** Makes a command fail with `code` and `message`, `times` times from now (every time without it); a command is its first words, such as `pod rm`, `run holder` (the run network's holder), `run --pod` (a container of a pod, the doctor's probe included; with `hangs` it never answers, leaving its container behind), or `pull <image reference>` for one image. */
    failing: (command: string, failure: { code?: number; message?: string; times?: number; hangs?: boolean } = {}) => {
      const file = path.join(directory, "failing.json");
      const failures = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      return writeFile(file, JSON.stringify({ ...failures, [command]: { code: failure.code ?? 125, message: failure.message ?? "the engine refused", times: failure.times, hangs: failure.hangs } }));
    },
    /** From now on the run containers (not the holders and probes) report that their pids controller rejected `count` forks and that their limit is `limit`; a count of zero is a limit never reached. */
    reachesProcessLimit: (reached: { limit: number; count?: number }) => writeFile(path.join(directory, "pids.json"), JSON.stringify({ limit: reached.limit, count: reached.count ?? 1 })),
    /** From now on the run containers (only those whose name, arguments or environment contain each of \`only\`) write a FIXED record text, by default the events of \`count\` killed processes, into their capture folder when their command ends, and the engine's monitor writes an empty \`oom\` file into the working directory of its client. \`record\` replaces the events text and \`peak\` the peak text (default 62914560, 60 MiB; false: none is written); \`cgroup\` makes a cgroup, reachable through inspect, whose memory.events holds that text, which nothing may read. */
    killsForMemory: (killed: { count?: number; only?: string[]; record?: string | false; peak?: string | false; cgroup?: string } = {}) => writeFile(path.join(directory, "memory.json"), JSON.stringify({ only: killed.only ?? [], record: killed.record === false ? "" : killed.record ?? `low 0\nhigh 0\nmax 0\noom ${killed.count ?? 1}\noom_kill ${killed.count ?? 1}\n`, peak: killed.peak === false ? "" : killed.peak ?? "62914560\n", cgroup: killed.cgroup ?? null })),
    /** The run containers are not killed for memory again. */
    staysWithinMemory: () => rm(path.join(directory, "memory.json"), { force: true }),
    /** The run containers report nothing about a process limit again. */
    staysUnderProcessLimit: () => rm(path.join(directory, "pids.json"), { force: true }),
    /** The engine healthy again. */
    healthy: () => rm(path.join(directory, "failing.json"), { force: true }),
    containers: () => readdir(path.join(directory, "containers")),
    /** The variables of the environment file the engine was given, by the name of each container it ran. */
    environments: async () => Object.fromEntries((await readFile(path.join(directory, "environments.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => {
      const [name, content] = JSON.parse(line) as [string, string];
      return [name, Object.fromEntries(content.split("\n").filter(Boolean).map((variable) => [variable.slice(0, variable.indexOf("=")), variable.slice(variable.indexOf("=") + 1)]))] as const;
    })) as Record<string, Record<string, string>>,
    calls: async () => (await readFile(path.join(directory, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]),
  };
}
