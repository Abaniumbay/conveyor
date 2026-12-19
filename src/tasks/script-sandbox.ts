// The confined launch of a native `script.run` step: the empty-root filesystem (#818) and the script
// network policy (#819) over the step's resolved access. Every failure here is a setup failure: the
// caller never falls back to the host and never records a result for it.

import { createHash, randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ConveyorConfig } from "../config/load";
import type { ImageSettings } from "../config/image-settings";
import { resolveStepAccess, resolveStepImage } from "../config/run-access";
import { scriptRunVariables } from "../config/run-environment";
import { resolveFilesystemPath } from "../core/paths";
import { agentEgressFor } from "../isolation/agent-egress";
import { containerGrantMounts } from "../isolation/container-grants";
import { packageCacheMount, prepareCacheVolume } from "../isolation/package-cache";
import { assertDockerIdentityMapped, assertServiceUser, CONTAINER_WORKSPACE, removeContainer, renderContainerArgv, renderEnvironmentFile, withoutInheritedProxies, type ContainerMount, type ContainerVolume } from "../isolation/container-launch";
import { startContainerNetwork } from "../isolation/container-network";
import { hostPlatform, prepareImage } from "../isolation/image-preparation";
import { PROXY_VARIABLES } from "../isolation/sandbox";
import { scriptFilesystemPlan } from "../isolation/script-filesystem";
import { findBubblewrap, startScriptLaunch, type ScriptLaunch } from "../isolation/script-network";
import { assertNoHostTmpWritableRoots } from "../isolation/scratch";
import { overlaps, protectedServiceLocations } from "../isolation/toolchain-paths";
import { DEFAULT_SCRIPT_INTERPRETER } from "../self";

export interface SandboxedScriptOptions {
  config: ConveyorConfig;
  repositoryId: string;
  repositoryFolder: string;
  workspace: string | null;
  stageId: string;
  /** Names the run's private directories; stable across the phases of one step instance. */
  instanceKey: string;
  script: string;
  /** The argv prefix the script path is appended to; `[]` executes the script itself. */
  interpreter: readonly string[] | undefined;
  readableFiles: readonly string[] | undefined;
  step: { image?: (Omit<ImageSettings, "pull"> & { pull?: ImageSettings["pull"] }) | undefined; environment?: Readonly<Record<string, string | null>> | undefined; writableRoots?: readonly string[] | undefined; toolchainPaths?: readonly string[] | undefined; httpsHosts?: readonly string[] | undefined } | undefined;
  /** The script's configured environment; `HOME` and `TMPDIR` are replaced by private directories. */
  env: Record<string, string>;
  /** The run's interrupt signal: a container is never started for a run interrupted while its image was prepared. */
  signal?: AbortSignal | undefined;
}

export interface SandboxedScript extends ScriptLaunch {
  /** Set when the script runs in a container: the engine whose start failures are setup failures. */
  container?: { engine: string };
  /** Releases the forwarding endpoints and removes the run's private directories. */
  close(): Promise<void>;
}

type SetupOptions = Omit<SandboxedScriptOptions, "instanceKey" | "env" | "step"> & {
  step: (NonNullable<SandboxedScriptOptions["step"]> & { environment?: Readonly<Record<string, string | null>> | undefined }) | undefined;
};

/** The pre-launch validation shared by the launch and the setup check: it builds the confinement plan or throws the setup failure. */
function validateSetup(
  options: SetupOptions & { env: Record<string, string> },
  directories: { directory: string; home: string; scratch: string },
  mode: { validateOnly: boolean; skipWorkingFolderChecks: boolean; container?: boolean },
) {
  const { config } = options;
  const folder = resolveFilesystemPath(options.workspace ?? options.repositoryFolder);
  const access = resolveStepAccess(config, { repositoryId: options.repositoryId, stageId: options.stageId }, options.step);

  // The working folder lies under service state (the workspaces directory, the Conveyor home): those
  // ancestors are not mounted, so only grants other than the folder itself are compared with them.
  const protectedLocations = protectedServiceLocations({ ...config, root: config.root });
  const ancestors = protectedLocations.filter((location) => folder === location || folder.startsWith(`${location}/`));
  // The script and its declared files live in the configuration folder, which the plan guards on its own
  // (`configurationFolders`): only exact files come from it. The locations that enclose it (the Conveyor home) give way.
  const root = resolveFilesystemPath(config.root);
  const enclosing = protectedLocations.filter((location) => root === location || root.startsWith(`${location}/`));
  const inFolder = (real: string) => real === folder || real.startsWith(`${folder}/`);
  const exposed = ancestors.filter((location) => !enclosing.includes(location));
  const grants = [
    ...access.writableRoots.map((declared) => ["writable root", declared] as const),
    ...access.toolchainPaths.map((declared) => ["toolchain path", declared] as const),
    ...(options.readableFiles ?? []).map((declared) => ["declared file", declared] as const),
  ];
  for (const [label, declared] of grants) {
    const real = resolveFilesystemPath(path.resolve(folder, declared));
    const clash = inFolder(real) ? undefined : exposed.find((location) => location !== folder && overlaps(real, location));
    if (clash) throw new Error(`script ${label} "${declared}" would expose the protected service location ${clash}`);
  }
  assertNoHostTmpWritableRoots(access.writableRoots);

  const interpreter = options.interpreter ?? DEFAULT_SCRIPT_INTERPRETER;
  const script = path.resolve(folder, options.script);
  const egress = agentEgressFor(config, options.repositoryId, { resolvedHttpsHosts: access.httpsHosts });
  // Where the run network is managed it alone supplies the proxy variables: a listed one would win over it as a `--setenv`.
  const planEnv = egress
    ? Object.fromEntries(Object.entries(options.env).filter(([name]) => !(PROXY_VARIABLES as readonly string[]).includes(name)))
    : options.env;
  if (mode.container) return { plan: undefined, planEnv, egress, interpreter, container: containerSetup(options, { folder, script, protectedLocations, ancestors, enclosing, root, access }) };
  const plan = scriptFilesystemPlan({
    // `[]` executes the script itself: the plan wants a command, so it gets the script and the duplicate argument is dropped.
    interpreter: interpreter.length === 0 ? [script] : interpreter,
    script,
    env: planEnv,
    ...(options.workspace ? { workspace: options.workspace } : { repository: options.repositoryFolder }),
    artifacts: directories.directory,
    home: directories.home,
    scratch: directories.scratch,
    // The working folder is writable, as it is for a script on the host; the other roots are the configured ones that exist.
    writable: [folder, ...access.writableRoots.filter((root) => existsSync(root))],
    readableFiles: (options.readableFiles ?? []).map((declared) => path.resolve(folder, declared)),
    toolchain: access.toolchainPaths,
    protectedLocations: protectedLocations.filter((location) => !ancestors.includes(location) && !enclosing.includes(location)),
    configurationFolders: [root],
    ...(mode.validateOnly ? { validateOnly: true } : {}),
    ...(mode.skipWorkingFolderChecks ? { skipWorkingFolderChecks: true } : {}),
  });
  // The launch looks for Bubblewrap on the script's own PATH; the check must reject what it would reject.
  findBubblewrap(planEnv.PATH);
  return { plan, planEnv, egress, interpreter, container: undefined };
}

/** The working-folder and script checks of a container launch: the same refusals as the plan's, without Bubblewrap or a host interpreter. */
function containerSetup(
  options: SetupOptions,
  at: { folder: string; script: string; protectedLocations: readonly string[]; ancestors: readonly string[]; enclosing: readonly string[]; root: string; access: { writableRoots: readonly string[]; toolchainPaths: readonly string[] } },
) {
  const { folder } = at;
  const script = resolveFilesystemPath(at.script);
  // A working folder strictly inside service state (a workspace) and the step's own repository folder are allowed; the state's own directories are not.
  const exact = at.protectedLocations.find((location) => location === folder && folder !== resolveFilesystemPath(options.repositoryFolder));
  if (exact) throw new Error(`script working folder "${options.workspace ?? options.repositoryFolder}" would expose the protected service location ${exact}`);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`script working folder does not exist: ${options.workspace ?? options.repositoryFolder}`);
  if (overlaps(folder, at.root)) throw new Error(`script working folder "${options.workspace ?? options.repositoryFolder}" would expose the configuration folder ${at.root}`);
  const locations = at.protectedLocations.filter((location) => !at.ancestors.includes(location) && !at.enclosing.includes(location));
  // Protected files inside the working folder are masked by an empty read-only file; anything else that overlaps it is refused.
  const hidden: string[] = [];
  for (const location of locations) {
    if (!overlaps(folder, location)) continue;
    if (!(location.startsWith(`${folder}/`) && existsSync(location) && statSync(location).isFile())) {
      throw new Error(`script working folder "${options.workspace ?? options.repositoryFolder}" would expose the protected service location ${location}`);
    }
    hidden.push(location);
  }
  const clash = locations.find((location) => overlaps(script, location));
  if (clash) throw new Error(`script file "${options.script}" would expose the protected service location ${clash}`);
  if (!existsSync(script) || !statSync(script).isFile()) throw new Error(`script file does not exist or is not a regular file: ${options.script}`);
  // The declared grants: mounted at their own paths under the guards of the Bubblewrap launch.
  const grants = containerGrantMounts({
    folder,
    writableRoots: at.access.writableRoots,
    toolchainPaths: at.access.toolchainPaths,
    readableFiles: (options.readableFiles ?? []).map((declared) => path.resolve(folder, declared)),
    protectedLocations: locations,
    configurationFolders: [at.root],
  });
  return { hidden, script, grants };
}

/**
 * Checks a sandboxed step's setup without launching it: the same validation as the launch, over the same
 * configuration, but nothing is created or started. Returns the setup failure the launch would throw, or nothing.
 * `skipWorkingFolderChecks` leaves out the working folder's existence and overlap checks, for a folder that only exists at run time.
 */
export function checkSandboxedScriptSetup(options: SetupOptions & { skipWorkingFolderChecks?: boolean }): Error | undefined {
  try {
    const env = scriptRunVariables(options.config, { repositoryId: options.repositoryId, itemId: "setup-check", stageId: options.stageId, step: options.step?.environment });
    const directory = path.join(options.config.settings.artifacts, "script-check");
    validateSetup({ ...options, env }, { directory, home: path.join(directory, "home"), scratch: path.join(directory, "scratch") }, { validateOnly: true, skipWorkingFolderChecks: options.skipWorkingFolderChecks === true });
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * Prepares the confined launch. Throws, before anything runs, when the confinement cannot be built:
 * an unreadable declared file, a grant that exposes the service's own state, a missing interpreter,
 * Bubblewrap missing from the script's PATH.
 */
export async function startSandboxedScript(options: SandboxedScriptOptions): Promise<SandboxedScript> {
  const { config } = options;
  const image = resolveStepImage(config, { repositoryId: options.repositoryId, stageId: options.stageId }, { settings: options.step });
  const key = createHash("sha256").update(options.instanceKey).digest("hex").slice(0, 12);
  const directory = path.join(config.settings.artifacts, `script-${key}`);
  const network = path.join(config.settings.artifacts, `script-net-${key}`);
  const home = path.join(directory, "home");
  const scratch = path.join(directory, "scratch");
  const release = async () => {
    await Promise.all([rm(directory, { recursive: true, force: true }), rm(network, { recursive: true, force: true })]).catch(() => undefined);
  };
  await release();
  try {
    await Promise.all([mkdir(home, { recursive: true }), mkdir(scratch, { recursive: true })]);
    if (image) return await startContainer(options, image, { directory, network, home, scratch, key, release });
    const { plan, planEnv, egress, interpreter } = validateSetup(options, { directory, home, scratch }, { validateOnly: false, skipWorkingFolderChecks: false });
    if (!plan) throw new Error("script confinement plan was not built");
    const environment = { ...planEnv, HOME: home, TMPDIR: scratch };
    const launch = await startScriptLaunch({
      directory: network,
      egress,
      filesystem: plan,
      argv: interpreter.length === 0 ? plan.argv.slice(0, 1) : plan.argv,
      env: environment,
    });
    return { ...launch, close: async () => { try { await launch.close(); } finally { await release(); } } };
  } catch (error) {
    await release();
    throw error;
  }
}

/** How long the run network's holder container may take to start listening (the engine starts a container, which can be slow). */
const NETWORK_READY_MS = 60_000;

/** The container paths of the step's private home, scratch and script. */
const CONTAINER_HOME = "/conveyor/home";
const CONTAINER_SCRATCH = "/conveyor/scratch";
const CONTAINER_SCRIPT_FOLDER = "/conveyor/script";

/**
 * The container launch: the image is prepared first, then the engine starts it with the working folder at
 * /workspace, the script as an exact read-only file and private home and scratch. Nothing here falls back
 * to Bubblewrap or the host; every failure is a setup failure.
 */
async function startContainer(
  options: SandboxedScriptOptions,
  image: ImageSettings,
  run: { directory: string; network: string; home: string; scratch: string; key: string; release: () => Promise<void> },
): Promise<SandboxedScript> {
  const { config } = options;
  const runtime = config.settings.containerRuntime;
  if (!runtime) throw new Error("settings.image is set but settings.containerRuntime is not: set settings.containerRuntime (engine docker or podman) in the root settings");
  const cache = config.repositories[options.repositoryId]?.settings.packageCache;
  const user = { uid: process.getuid!(), gid: process.getgid!() };
  assertServiceUser(user);
  const { container, interpreter, egress, planEnv } = validateSetup(options, run, { validateOnly: false, skipWorkingFolderChecks: false, container: true });
  const folder = resolveFilesystemPath(options.workspace ?? options.repositoryFolder);
  await prepareImage({ engine: runtime.engine, ...image });
  const executable = Bun.which(runtime.engine, { PATH: process.env.PATH ?? "" });
  if (executable === null) throw new Error(`container engine ${runtime.engine} is not installed: install ${runtime.engine} and make it available on PATH`);
  // The engine client needs the service's own environment (daemon address, rootless runtime directory); the script gets only its environment file.
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const graceMs = config.settings.interruptGraceMs ?? 10_000;
  if (runtime.engine === "docker") await assertDockerIdentityMapped(executable, env, graceMs);
  // Preparation can take long; a run interrupted meanwhile must not start its external apply.
  if (options.signal?.aborted) throw new Error("the run was interrupted before the container started");

  if (cache) await prepareCacheVolume({ executable, engine: runtime.engine, env, timeoutMs: graceMs }, packageCacheMount(options.repositoryId, cache.target), { reference: image.reference, platform: hostPlatform() }, user);

  // A script inside the working folder is read-only through its /workspace path too, not only through its own mount.
  const insideFolder = container!.script.startsWith(`${folder}/`);
  const scriptTarget = insideFolder
    ? path.posix.join(CONTAINER_WORKSPACE, path.relative(folder, container!.script))
    : `${CONTAINER_SCRIPT_FOLDER}/${path.basename(container!.script)}`;
  const mounts: (ContainerMount | ContainerVolume)[] = [
    { source: folder, target: CONTAINER_WORKSPACE, readOnly: false },
    { source: container!.script, target: scriptTarget, readOnly: true },
    { source: run.home, target: CONTAINER_HOME, readOnly: false },
    { source: run.scratch, target: CONTAINER_SCRATCH, readOnly: false },
    ...container!.grants.filter((grant) => grant.target !== scriptTarget),
    ...(cache ? [packageCacheMount(options.repositoryId, cache.target)] : []),
    ...container!.hidden.map((location) => ({ source: "/dev/null", target: path.posix.join(CONTAINER_WORKSPACE, path.relative(folder, location)), readOnly: true })),
  ];
  // The host's PATH names host directories: only an explicitly configured PATH is passed, else the image's own applies.
  const explicit = scriptRunVariables(config, { repositoryId: options.repositoryId, itemId: "container", stageId: options.stageId, step: options.step?.environment }, {});
  // Where the run network is managed it alone supplies the proxy variables (`planEnv` leaves the configured ones out).
  const { PATH: _hostPath, HOME: _home, TMPDIR: _tmp, ...configured } = planEnv;
  // The working folder only exists at /workspace in the container.
  const inContainer = (value: string) => (value === folder ? CONTAINER_WORKSPACE : value.startsWith(`${folder}/`) ? path.posix.join(CONTAINER_WORKSPACE, value.slice(folder.length + 1)) : value);
  // Without a policy the container has no network; with one it joins the run network that routes to the proxy and the declared services.
  const runNetwork = await startContainerNetwork({
    directory: run.network,
    egress,
    signal: options.signal,
    engine: { engine: runtime.engine, ociRuntime: runtime.ociRuntime, executable, env, image: image.reference, platform: hostPlatform(), user, timeoutMs: graceMs, readyTimeoutMs: NETWORK_READY_MS },
  });
  try {
    if (options.signal?.aborted) throw new Error("the run was interrupted before the container started");
    const environment = withoutInheritedProxies(runtime.engine, {
      ...Object.fromEntries(Object.entries(configured).map(([name, value]) => [name, inContainer(value)])),
      ...(explicit.PATH !== undefined ? { PATH: inContainer(explicit.PATH) } : {}),
      ...runNetwork.environment,
      HOME: CONTAINER_HOME,
      TMPDIR: CONTAINER_SCRATCH,
    });
    const environmentFile = path.join(run.directory, "environment");
    await writeFile(environmentFile, renderEnvironmentFile(environment), { mode: 0o600 });
    const name = `conveyor-script-${run.key}-${randomBytes(4).toString("hex")}`;
    const argv = [executable, ...renderContainerArgv({
      engine: runtime.engine,
      ociRuntime: runtime.ociRuntime,
      name,
      image: image.reference,
      platform: hostPlatform(),
      workdir: CONTAINER_WORKSPACE,
      mounts,
      network: runNetwork.network,
      environment,
      environmentFile,
      user,
      command: interpreter.length === 0 ? [scriptTarget] : [...interpreter, scriptTarget],
    })];
    return {
      argv, env, container: { engine: runtime.engine },
      close: async () => {
        try {
          // Stopping the engine client does not always stop its container: remove it by name and confirm it.
          await removeContainer(executable, name, env, graceMs);
        } finally {
          try {
            await runNetwork.close();
          } finally {
            await run.release();
          }
        }
      },
    };
  } catch (error) {
    await runNetwork.close().catch(() => undefined);
    throw error;
  }
}
