// The confined launch of a native `script.run` step: the empty-root filesystem (#818) and the script
// network policy (#819) over the step's resolved access. Every failure here is a setup failure: the
// caller never falls back to the host and never records a result for it.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import type { ConveyorConfig } from "../config/load";
import { resolveStepAccess } from "../config/run-access";
import { scriptRunVariables } from "../config/run-environment";
import { resolveFilesystemPath } from "../core/paths";
import { agentEgressFor } from "../isolation/agent-egress";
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
  step: { writableRoots?: readonly string[] | undefined; toolchainPaths?: readonly string[] | undefined; httpsHosts?: readonly string[] | undefined } | undefined;
  /** The script's configured environment; `HOME` and `TMPDIR` are replaced by private directories. */
  env: Record<string, string>;
}

export interface SandboxedScript extends ScriptLaunch {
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
  mode: { validateOnly: boolean; skipWorkingFolderChecks: boolean },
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
  return { plan, planEnv, egress, interpreter };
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
    const { plan, planEnv, egress, interpreter } = validateSetup(options, { directory, home, scratch }, { validateOnly: false, skipWorkingFolderChecks: false });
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
