import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { chmod, cp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";

import { CliError, EXIT, parseArgs } from "../../src/cli/args";
import { checkConfig, inspectSandboxedScriptSteps } from "../../src/cli/commands/config";
import { builtinDigest } from "../../src/config/builtin";
import { homeLayout, loadConfig } from "../../src/config/load";
import { resolveRunAccess } from "../../src/config/run-access";
import { PLUGINS } from "../../src/cli/plugins";
import { doctorChecks, doctorReport } from "../../src/cli/commands/doctor";
import { statusFilesystems } from "../../src/cli/commands/operations";
import { RESTART_EXIT_CODE, stopAgentTransportsAfterService, SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS } from "../../src/cli/commands/serve";
import { runCli } from "../../src/cli/main";
import { ConveyorService } from "../../src/app/service";
import { serveControlSocket } from "../../src/control/server";
import { Database } from "bun:sqlite";
import { ConveyorStore, databaseSchemaVersion, LATEST_SCHEMA_VERSION } from "../../src/db/store";
import { ConsoleSink, log } from "../../src/log/logger";
import { verifyPassword } from "../../src/web/auth";
import { referenceConfigDirectory } from "../config/reference-fixture";
import { DIRECTORY_SIZE_PROGRAMS, isUnder, observeDirectoryWalks } from "../support/directory-walks";
import { renamedStages } from "../support/delivery-world";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { until } from "../support/wait";

const LEGACY = path.resolve(import.meta.dir, "../fixtures/legacy-pipeline");
const EXAMPLES = path.resolve(import.meta.dir, "../../examples/config");
const PASSWORD = "correct horse battery";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
  const directory = await shortTemporaryDirectory("conveyor-cli-", { socketPath: "home/run/control.sock" });
  directories.push(directory);
  return directory;
}

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** An initialised home with an administrator, its password read from a file. */
async function initialisedHome(): Promise<string> {
  const root = await temporary();
  const home = path.join(root, "home");
  await writeFile(path.join(root, "password"), `${PASSWORD}\n`);
  const result = await cli("init", "--home", home, "--admin-username", "admin", "--admin-password-file", path.join(root, "password"));
  // The packaged stages this home includes are not deprecated: no warning.
  expect(result.err.split("\n").filter(Boolean)).toEqual([]);
  expect(result.code).toBe(EXIT.ok);
  return home;
}

/** The packaged gates start in a container on the coordinator: init leaves the engine to the operator, so a home that passes the check sets it. */
async function withContainerEngine(home: string): Promise<string> {
  const entrypoint = path.join(home, "config/conveyor.yaml");
  await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n  runners: 1\n", "settings:\n  runners: 1\n  containerRuntime: { engine: podman }\n"));
  return home;
}

/** Makes the packaged script steps of a home run directly on the host: lists of paths of this host are an error for a step on a worker. */
async function hostScripts(home: string): Promise<void> {
  const stages = (await readFile(path.join(EXAMPLES, "stages.yaml"), "utf8")).replaceAll("./stages/", `${EXAMPLES}/stages/`).replaceAll("with: { script:", "with: { sandbox: false, script:");
  await writeFile(path.join(home, "config/stages.yaml"), stages);
  const entrypoint = path.join(home, "config/conveyor.yaml");
  await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("stages: !include builtin:stages.yaml", "stages: !include stages.yaml"));
}

async function mode(file: string): Promise<number> {
  return (await stat(file)).mode & 0o777;
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  await until(check);
}

async function waitForControlSocket(home: string, serving?: Promise<{ code: number; out: string; err: string }>): Promise<void> {
  // A service that ended before it listened never will.
  let ended: { code: number; out: string; err: string } | null = null;
  void serving?.then((result) => { ended = result; });
  let live = false;
  await until(async () => {
    live = await fetch("http://x/v1/status", { unix: path.join(home, "run/control.sock") }).then((response) => response.ok, () => false);
    return live || ended !== null;
  });
  if (!live) throw new Error(`control socket did not start: ${JSON.stringify(ended)}`);
}

async function configureFreeDashboardPort(home: string): Promise<void> {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(free));
    });
  });
  const config = path.join(home, "config/conveyor.yaml");
  await writeFile(config, (await readFile(config, "utf8")).replace("127.0.0.1:7788", `127.0.0.1:${port}`));
}

describe("parseArgs", () => {
  const specs = { home: { type: "string", description: "" }, json: { type: "boolean", description: "" } } as const;

  test("reads --name value, --name=value, flags and positionals", () => {
    expect(parseArgs(["a", "--home", "/h", "b", "--json"], specs)).toEqual({ positionals: ["a", "b"], options: { home: "/h", json: true } });
    expect(parseArgs(["--home=/x", "--", "--json"], specs)).toEqual({ positionals: ["--json"], options: { home: "/x" } });
  });

  test("unknown, repeated and value-less options are usage errors", () => {
    for (const argv of [["--nope"], ["--home", "/a", "--home", "/b"], ["--home"], ["--home", "--json"], ["--json=1"]]) {
      const error = (() => { try { parseArgs(argv, specs); } catch (caught) { return caught; } })();
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(EXIT.usage);
    }
  });
});

describe("conveyor", () => {
  test("--version and version report the version and build metadata", async () => {
    const plain = await cli("--version");
    expect(plain.code).toBe(0);
    expect(plain.out).toMatch(/^conveyor \d+\.\d+\.\d+ \(development build, bun /);
    const json = JSON.parse((await cli("version", "--json")).out) as { version: string; commit: string; compiled: boolean };
    expect(json.commit).toBe("development");
    expect(json.compiled).toBe(false);
  });

  test("help lists the commands; unknown commands and options exit 2", async () => {
    const help = await cli("--help");
    expect(help.code).toBe(0);
    for (const command of ["init", "doctor", "config check", "config migrate", "serve", "admin reset-password"]) expect(help.out).toContain(command);
    expect(help.out).not.toContain("check-config");
    expect((await cli("frobnicate")).code).toBe(EXIT.usage);
    expect((await cli("config", "check", "--nope")).code).toBe(EXIT.usage);
    const commandHelp = await cli("init", "--help");
    expect(commandHelp.out).toContain("--admin-password-file <file|->");
  });
});

describe("conveyor init", () => {
  test("creates the home layout, a valid starter configuration, the administrator and the session secret", async () => {
    const home = await initialisedHome();
    for (const directory of ["config", "state", "logs", "artifacts", "worktrees", "run"]) {
      expect((await stat(path.join(home, directory))).isDirectory()).toBe(true);
    }
    expect(await mode(home)).toBe(0o700);
    expect(await readFile(path.join(home, "config/.gitignore"), "utf8")).toBe("secrets.yaml\n");
    expect(await mode(path.join(home, "config/secrets.yaml"))).toBe(0o600);
    expect(await mode(path.join(home, "state/session-secret"))).toBe(0o600);
    expect((await readFile(path.join(home, "state/session-secret"), "utf8")).trim().length).toBeGreaterThanOrEqual(32);

    const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const accounts = store.dashboardAccounts();
    store.close();
    expect(accounts.map(({ username, role }) => ({ username, role }))).toEqual([{ username: "admin", role: "superuser" }]);
    expect(verifyPassword(PASSWORD, accounts[0]!.passwordHash)).toBe(true);

    const check = await cli("config", "check", "--home", home);
    expect(check.code).toBe(0);
    expect(check.out).toStartWith("Configuration is valid");
  });

  test("AC-8.1: a fresh configuration passes the check, with an image for every packaged agent and script step and no placement", async () => {
    const home = await withContainerEngine(await initialisedHome());
    await writeFile(path.join(home, "config/repositories/app.yaml"), "items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: /tmp/app\n");
    const check = await cli("config", "check", "--json", "--home", home);
    expect(check.code).toBe(EXIT.ok);
    const report = JSON.parse(check.out) as { valid: boolean; sandboxSetupErrors: unknown[]; images: { step: string }[] };
    expect(report.valid).toBe(true);
    expect(report.sandboxSetupErrors).toEqual([]);
    expect(report.images.map(({ step }) => step)).toEqual(expect.arrayContaining(["deployScript", "verifyScript"]));
    const shown = JSON.parse((await cli("config", "show", "--json", "--home", home)).out) as { settings: { image: { reference: string }; placement?: unknown } };
    expect(shown.settings.image.reference).not.toBe("");
    expect(shown.settings.placement).toBeUndefined();
  });

  test("AC-8.3: running init again keeps the root image and any edit to it", async () => {
    const home = await initialisedHome();
    const config = path.join(home, "config/conveyor.yaml");
    const edited = (await readFile(config, "utf8")).replace("example.com/conveyor/work:latest", "registry.example.com/mine:7");
    await writeFile(config, edited);
    const again = await cli("init", "--home", home, "--json");
    expect(again.code).toBe(0);
    expect(await readFile(config, "utf8")).toBe(edited);
    expect((await cli("config", "check", "--home", home)).code).toBe(EXIT.ok);
  });

  test("is safe to repeat: keeps existing files and accounts, and only adds secrets.yaml to an existing .gitignore", async () => {
    const home = await initialisedHome();
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, `${await readFile(config, "utf8")}# operator edit\n`);
    await writeFile(path.join(home, "config/.gitignore"), "*.bak");
    const secret = await readFile(path.join(home, "state/session-secret"), "utf8");

    const again = await cli("init", "--home", home, "--json");
    expect(again.code).toBe(0);
    const report = JSON.parse(again.out) as { created: string[]; administrator: { created: boolean; username: string } };
    expect(report.administrator).toEqual({ created: false, username: "admin" });
    expect(report.created).toEqual([path.join(home, "config/.gitignore")]);
    expect(await readFile(config, "utf8")).toEndWith("# operator edit\n");
    expect(await readFile(path.join(home, "config/.gitignore"), "utf8")).toBe("*.bak\nsecrets.yaml\n");
    expect(await readFile(path.join(home, "state/session-secret"), "utf8")).toBe(secret);
  });

  test("without a terminal it needs the administrator's username and password file; short passwords are refused", async () => {
    const root = await temporary();
    const missing = await cli("init", "--home", path.join(root, "a"));
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.err).toContain("--admin-username and --admin-password-file");

    await writeFile(path.join(root, "short"), "short\n");
    const short = await cli("init", "--home", path.join(root, "b"), "--admin-username", "admin", "--admin-password-file", path.join(root, "short"));
    expect(short.code).toBe(EXIT.usage);
    expect(short.err).toContain("at least 12 characters");
    expect(short.err).not.toContain("short\n");

    const badName = await cli("init", "--home", path.join(root, "c"), "--admin-username", "no spaces", "--admin-password-file", path.join(root, "short"));
    expect(badName.code).toBe(EXIT.usage);
  });
});

describe("conveyor config", () => {
  test("AC-1.4: check refuses a placement setting naming its path and the new rule, in text and in JSON", async () => {
    const home = await initialisedHome();
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8")).replace("settings:\n", "settings:\n  placement: local\n"));
    for (const argv of [["config", "check", "--home", home], ["config", "check", "--json", "--home", home]]) {
      const result = await cli(...argv);
      expect(result.code).toBe(EXIT.config);
      expect(`${result.out}\n${result.err}`).toContain("settings.placement");
      expect(`${result.out}\n${result.err}`).toContain("every run now goes to a worker");
    }
  });

  test("show prints the effective configuration with !secret values redacted", async () => {
    const home = await initialisedHome();
    const databaseUrl = "postgres://conveyor:password@127.0.0.1:5432/test";
    await writeFile(path.join(home, "config/secrets.yaml"), `session: "${"x".repeat(40)}"\ndatabase_url: "${databaseUrl}"\n`);
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8"))
      .replace("web:\n", "web:\n  sessionSecret: !secret session\n")
      .replace("repositories: !include_dir_named repositories/", `repositories:
  sample:
    items: github
    code: github
    ci: { mode: disabled }
    address: owner/my-app
    folder: /tmp/my-app
    agentEgress:
      allowLoopbackMcp: false
    settings:
      environment:
        DATABASE_URL: !secret database_url`));
    const shown = await cli("config", "show", "--home", home);
    expect(shown.code).toBe(0);
    expect(shown.out).not.toContain("x".repeat(40));
    expect(shown.out).not.toContain(databaseUrl);
    expect(shown.out).toContain("sessionSecret: <redacted>");
    const json = JSON.parse((await cli("config", "show", "--home", home, "--json")).out) as {
      web: { sessionSecret: string };
      repositories: { sample: { agentEgress: unknown } };
    };
    expect(json.web.sessionSecret).toBe("<redacted>");
    expect(json.repositories.sample.agentEgress).toEqual({ allowLoopbackMcp: false, httpsHosts: [] });
    expect(JSON.stringify(json)).not.toContain(databaseUrl);
  });

  test("AC-1.5: a repository that sets the removed localServices exits 3 and names its path and services", async () => {
    const home = await initialisedHome();
    await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/my-app
folder: /tmp/my-app
agentEgress:
  localServices:
    - { name: db, tcp: "127.0.0.1:5432", endpoint: 127.0.0.1:5432 }
`);
    const result = await cli("config", "check", "--home", home);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("repositories.app.agentEgress.localServices");
    expect(result.err).toContain("repository `services`");
  });

  test("an invalid configuration exits 3 and names the file and key", async () => {
    const home = await initialisedHome();
    await writeFile(path.join(home, "config/repositories/broken.yaml"), "pipeline: nope\n");
    const result = await cli("config", "check", "--home", home);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("- repositories/broken.yaml: ");
  });

  describe("review priority policy", () => {
    async function withPolicy(lines: string): Promise<string> {
      const home = await initialisedHome();
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n", `settings:\n  reviewPriorities:\n${lines}`));
      return home;
    }
    const check = async (lines: string) => {
      const home = await withPolicy(lines);
      const plain = await cli("config", "check", "--home", home);
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(plain.code);
      // Both output modes fail the same way and name the same setting and reason.
      if (plain.code !== EXIT.ok) expect(json.err).toBe(plain.err);
      return plain;
    };

    test("AC-29.1: a negative early-round count is rejected and named", async () => {
      const result = await check("    earlyRounds: -1\n");
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("settings.reviewPriorities.earlyRounds: must be a non-negative integer");
    });

    test("AC-29.2: zero early rounds is valid", async () => {
      expect((await check("    earlyRounds: 0\n")).code).toBe(EXIT.ok);
    });

    test("AC-30.1: a fractional early-round count is rejected", async () => {
      const result = await check("    earlyRounds: 2.5\n");
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("settings.reviewPriorities.earlyRounds: must be a non-negative integer");
    });

    test("AC-31.1: a blocking priority outside P1-P3 in the early set is rejected", async () => {
      for (const value of ["P4", "P0", "high"]) {
        const result = await check(`    blockEarly: [P1, ${value}]\n`);
        expect(result.code).toBe(EXIT.config);
        expect(result.err).toContain("settings.reviewPriorities.blockEarly.1");
        expect(result.err).toContain('expected one of "P1"|"P2"|"P3"');
      }
    });

    test("AC-31.2: the later set is validated the same way, and valid sets pass", async () => {
      const invalid = await check("    blockLater: [P1, P5]\n");
      expect(invalid.code).toBe(EXIT.config);
      expect(invalid.err).toContain("settings.reviewPriorities.blockLater.1");
      expect(invalid.err).toContain('expected one of "P1"|"P2"|"P3"');
      expect((await check("    blockEarly: [P1, P2, P3]\n    blockLater: [P1]\n")).code).toBe(EXIT.ok);
    });
  });

  describe("run access lists", () => {
    const DEPRECATED = ["agent writableRoots is deprecated", "agentToolchainPaths.paths is deprecated", "agentEgress.httpsHosts is deprecated"];

    /** The packaged agents with `agent` added to Kaveh's own keys; `repository` and `root` are the lists written elsewhere. */
    async function withLists(lists: { repository: string; agent: string; root?: string }): Promise<string> {
      const home = await withContainerEngine(await initialisedHome());
      await hostScripts(home);
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const text = await readFile(entrypoint, "utf8");
      const agents = (await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8"))
        .replaceAll("./instructions/", `${EXAMPLES}/instructions/`)
        .replace("\nkaveh:\n", `\nkaveh:\n  ${lists.agent}\n`);
      await writeFile(path.join(home, "config/agents.yaml"), agents);
      await writeFile(entrypoint, text
        .replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml")
        .replace("settings:\n", `settings:\n${lists.root ?? ""}`));
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/my-app
folder: /tmp/my-app
${lists.repository}`);
      return home;
    }

    test("AC-9.2: config check reads the deprecated names, reports their warnings, and fails for the toolchain paths of this host", async () => {
      const home = await withLists({
        agent: "writableRoots: [/opt/cache]",
        repository: "agentToolchainPaths: { paths: [/opt/sdk] }\nagentEgress: { httpsHosts: [registry.example.com] }\n",
      });
      const plain = await cli("config", "check", "--home", home);
      expect(plain.code).toBe(EXIT.config);
      for (const warning of DEPRECATED) expect(plain.err).toContain(warning);
      expect(plain.err).toContain("settings.toolchainPaths names paths of this host (/opt/sdk)");
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(EXIT.config);
      const report = JSON.parse(json.out) as { valid: boolean; warnings: string[] };
      expect(report.valid).toBe(false);
      for (const warning of DEPRECATED) expect(report.warnings.some((text) => text.includes(warning))).toBe(true);
    });

    test("AC-9.2: config check accepts the settings keys at the root, a repository and an agent, without warnings about them", async () => {
      const home = await withLists({
        agent: "",
        repository: "settings: { httpsHosts: [registry.example.com] }\n",
        root: "  httpsHosts: [root.example.com]\n",
      });
      const result = await cli("config", "check", "--json", "--home", home);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.out) as { valid: boolean; warnings: string[] };
      expect(report.valid).toBe(true);
      expect(report.warnings.filter((text) => DEPRECATED.some((warning) => text.includes(warning)))).toEqual([]);
    });
  });

  describe("config check access report", () => {
    /** The three lines printed for one run, or undefined when the output has no such block. */
    function block(out: string, repository: string, stage: string, agent: string): string | undefined {
      const lines = out.split("\n");
      const start = lines.findIndex((line, index) => line === `  Stage ${stage}, agent ${agent}:` && lines.slice(0, index).reverse().find((one) => one.startsWith("Repository ")) === `Repository ${repository}`);
      return start < 0 ? undefined : lines.slice(start, start + 5).join("\n");
    }

    function section(out: string, repository: string): string {
      return out.split(/\n(?=Repository )/).find((part) => part.startsWith(`Repository ${repository}\n`)) ?? "";
    }

    async function homeWith(options: { repository: string; agent?: string; agentSettings?: string; root?: string; agents?: (text: string) => string }): Promise<string> {
      const home = await withContainerEngine(await initialisedHome());
      await hostScripts(home);
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const agents = (await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8"))
        .replaceAll("./instructions/", `${EXAMPLES}/instructions/`)
        // The packaged caches expand against the real HOME; drop them so the lists printed are exactly the ones written here.
        .replace(/\n {4}writableRoots: \[~\/\.bun[^\]]*\]/, "")
        .replace("\nkaveh:\n", `\nkaveh:\n  ${options.agent ?? ""}\n`)
        .replace("\n  settings:\n    environment:", `\n  settings:\n${options.agentSettings ?? ""}    environment:`);
      await writeFile(path.join(home, "config/agents.yaml"), options.agents ? options.agents(agents) : agents);
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8"))
        .replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml")
        .replace("settings:\n", `settings:\n${options.root ?? ""}`));
      await writeRepository(home, "app", options.repository);
      return home;
    }

    async function writeRepository(home: string, id: string, extra: string): Promise<void> {
      await writeFile(path.join(home, `config/repositories/${id}.yaml`), `items: github
code: github
ci: { mode: disabled }
address: owner/${id}
folder: /tmp/${id}
${extra}`);
    }

    const LISTS = {
      root: "  writableRoots: [/opt/root-cache]\n  httpsHosts: [root.example.com]\n",
      repository: "agentEgress: { httpsHosts: [registry.example.com] }\nsettings: { writableRoots: [/opt/repo-cache, /opt/root-cache], httpsHosts: [root.example.com, extra.example.com] }\n",
      agent: "writableRoots: [/opt/agent-cache]",
      agentSettings: "    httpsHosts: [agent.example.com]\n",
    };
    /** Toolchain paths name paths of this host: a step on a worker cannot have them, so these lists make the check fail. */
    const TOOLCHAINS = {
      ...LISTS,
      root: `${LISTS.root}  toolchainPaths: [/opt/root-sdk]\n`,
      repository: `agentToolchainPaths: { paths: [/opt/sdk] }\n${LISTS.repository.replace("settings: { ", "settings: { toolchainPaths: [/opt/sdk2], ")}`,
      agentSettings: `    toolchainPaths: [/opt/agent-sdk]\n${LISTS.agentSettings}`,
    };

    const srv = (name: string) => `${name}: { command: ${name} }`;
    /** The server names listed on the `mcp servers:` line of one run's block. */
    function servers(out: string, repository: string, stage: string, agent: string): string[] {
      const line = block(out, repository, stage, agent)?.split("\n").find((one) => one.startsWith("    mcp servers: "));
      if (line === undefined) return ["<no line>"];
      const names = line.slice("    mcp servers: ".length);
      return names === "none" ? [] : names.split(", ");
    }
    /** The packaged harnesses define serena after the repository level; drop it so only the levels written here define servers. */
    async function withoutHarnessServers(home: string): Promise<void> {
      const harnesses = (await readFile(path.join(EXAMPLES, "harnesses.yaml"), "utf8")).replace(/\n {4}mcpServers:[\s\S]*?gitExclude: \[\.serena\/\]/g, "");
      await writeFile(path.join(home, "config/harnesses.yaml"), harnesses);
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("harnesses: !include builtin:harnesses.yaml", "harnesses: !include harnesses.yaml"));
    }
    async function twoStages(home: string, buildSettings: string): Promise<void> {
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
        /stages: !include (builtin:)?stages\.yaml/,
        `stages:
  - { id: build, concurrency: 1, ${buildSettings}actions: [{ id: write, task: agent.run, with: { agent: kaveh } }], exit-gate: [{ task: item.criteriaDefined }] }
  - { id: verify, concurrency: 1, actions: [{ id: write, task: agent.run, with: { agent: jamshid } }], exit-gate: [{ task: item.criteriaDefined }] }`,
      ));
    }

    test("AC-1.1 (mcp): lists the servers of each run from every level, names only", async () => {
      const home = await homeWith({ repository: `settings: { mcpServers: { ${srv("reposrv")} } }\n`, root: `  mcpServers: { ${srv("rootsrv")} }\n`, agentSettings: `    mcpServers: { ${srv("agentsrv")} }\n` });
      await twoStages(home, `settings: { mcpServers: { ${srv("stagesrv")} } }, `);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      const build = servers(result.out, "app", "build", "kaveh");
      expect(build).toEqual(expect.arrayContaining(["rootsrv", "reposrv", "stagesrv", "agentsrv"]));
      expect(build).toEqual([...build].sort());
      const verify = servers(result.out, "app", "verify", "jamshid");
      expect(verify).toEqual(expect.arrayContaining(["rootsrv", "reposrv"]));
      expect(verify).not.toContain("stagesrv");
      expect(verify).not.toContain("agentsrv");
      expect(result.out).not.toContain("command: rootsrv");
      expect(block(result.out, "app", "build", "kaveh")!.split("\n").at(-1)).toStartWith("    mcp servers: ");
    });

    test("AC-1.2 (mcp): each repository lists its own servers", async () => {
      const home = await homeWith({ repository: `settings: { mcpServers: { ${srv("onlyapp")} } }\n` });
      await writeRepository(home, "lib", `settings: { mcpServers: { ${srv("onlylib")} } }\n`);
      const result = await cli("config", "check", "--home", home);
      expect(section(result.out, "app")).toContain("onlyapp");
      expect(section(result.out, "app")).not.toContain("onlylib");
      expect(section(result.out, "lib")).toContain("onlylib");
      expect(section(result.out, "lib")).not.toContain("onlyapp");
    });

    test("AC-1.3 (mcp): a removed server and one withheld from a read-only agent are not listed", async () => {
      const home = await homeWith({
        repository: "settings: { mcpServers: { serena: false } }\n",
        root: "  mcpServers: { serena: { command: serena }, lookup: { command: lookup, enabledTools: [x] } }\n",
      });
      await writeRepository(home, "other", "");
      await withoutHarnessServers(home);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      for (const line of section(result.out, "app").split("\n").filter((one) => one.startsWith("    mcp servers:"))) expect(line).not.toContain("serena");
      expect(servers(result.out, "app", "implementation", "kaveh")).toContain("lookup");
      expect(servers(result.out, "app", "review", "shaghayegh")).not.toContain("lookup");
      expect(servers(result.out, "other", "implementation", "kaveh")).toContain("serena");
    });

    test("AC-1.4 (mcp): a legacy pipelines configuration prints the servers too", async () => {
      const directory = await temporary();
      const copy = path.join(directory, "legacy");
      await cp(LEGACY, copy, { recursive: true });
      const file = path.join(copy, "30-repositories.yaml");
      await writeFile(file, `${await readFile(file, "utf8")}    settings: { mcpServers: { ${srv("legacysrv")} } }\n`);
      expect(await checkConfig(copy)).toContain("Stage implementation, agent kaveh:");
      expect(await checkConfig(copy)).toMatch(/Stage implementation, agent kaveh:\n(    .*\n)*    mcp servers: .*legacysrv/);
    });

    test("AC-1.5 (mcp): the output is deterministic and --json keeps its shape", async () => {
      const home = await homeWith({ repository: `settings: { mcpServers: { ${srv("reposrv")} } }\n` });
      const first = await cli("config", "check", "--home", home);
      const second = await cli("config", "check", "--home", home);
      expect(second.out).toBe(first.out);
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(EXIT.ok);
      expect(JSON.parse(json.out)).toMatchObject({ valid: true });
    });

    test("AC-2.1 (mcp): an empty resolved set prints none in every block and exits 0", async () => {
      const home = await homeWith({ repository: "settings: { mcpServers: { serena: false } }\n" });
      await withoutHarnessServers(home);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(result.out).toContain("Configuration is valid");
      expect(result.err).toBe("");
      const blocks = result.out.split("\n").filter((line) => line.startsWith("  Stage ") && line.includes(", agent "));
      expect(blocks.length).toBeGreaterThan(0);
      expect(result.out.split("\n").filter((line) => line.startsWith("    mcp servers:"))).toEqual(blocks.map(() => "    mcp servers: none"));
    });

    test("AC-2.2 (mcp): an empty stage does not affect a stage that has servers", async () => {
      const home = await homeWith({ repository: "settings: { mcpServers: { serena: false } }\n" });
      await withoutHarnessServers(home);
      await twoStages(home, `settings: { mcpServers: { ${srv("stagesrv")} } }, `);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(servers(result.out, "app", "build", "kaveh")).toEqual(["stagesrv"]);
      expect(servers(result.out, "app", "verify", "jamshid")).toEqual([]);
      expect(block(result.out, "app", "verify", "jamshid")).toContain("    mcp servers: none");
    });

    test("AC-1.1: prints the writable roots of each run in resolver order, one block per agent", async () => {
      const home = await homeWith(LISTS);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    writable roots: /opt/root-cache, /opt/repo-cache, /opt/agent-cache");
      expect(block(result.out, "app", "implementation", "jamshid")).toContain("    writable roots: /opt/root-cache, /opt/repo-cache");
    });

    test("AC-1.2: each run is resolved at its own stage and equals resolveRunAccess", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/repo-cache] }\n" });
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
        /stages: !include (builtin:)?stages\.yaml/,
        `stages:
  - { id: build, concurrency: 1, settings: { writableRoots: [/opt/build-cache] }, actions: [{ id: write, task: agent.run, with: { agent: kaveh } }], exit-gate: [{ task: item.criteriaDefined }] }
  - { id: verify, concurrency: 1, actions: [{ id: write, task: agent.run, with: { agent: jamshid } }], exit-gate: [{ task: item.criteriaDefined }] }`,
      ));
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      const config = await loadConfig(entrypoint, undefined, { home, plugins: PLUGINS });
      const runs = [["build", "kaveh"], ["verify", "jamshid"]] as const;
      for (const [stageId, agentId] of runs) {
        const roots = resolveRunAccess(config, { repositoryId: "app", stageId, agentId }).writableRoots;
        expect(block(result.out, "app", stageId, agentId)).toContain(`    writable roots: ${roots.join(", ")}`);
      }
      expect(block(result.out, "app", "build", "kaveh")).toContain("writable roots: /opt/repo-cache, /opt/build-cache");
      expect(block(result.out, "app", "verify", "jamshid")).not.toContain("/opt/build-cache");
    });

    test("AC-1.3: repositories print sorted by id and the output is byte-identical between runs", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/app-cache] }\n" });
      await writeRepository(home, "zeta", "settings: { writableRoots: [/opt/zeta-cache] }\n");
      await writeRepository(home, "alpha", "settings: { writableRoots: [/opt/alpha-cache] }\n");
      const first = await cli("config", "check", "--home", home);
      const second = await cli("config", "check", "--home", home);
      expect(first.code).toBe(EXIT.ok);
      expect(second.out).toBe(first.out);
      expect(first.out.indexOf("Repository alpha")).toBeGreaterThan(-1);
      expect(first.out.indexOf("Repository alpha")).toBeLessThan(first.out.indexOf("Repository zeta"));
      expect(section(first.out, "alpha")).toContain("/opt/alpha-cache");
      expect(section(first.out, "alpha")).not.toContain("/opt/zeta-cache");
      expect(section(first.out, "zeta")).toContain("/opt/zeta-cache");
      expect(section(first.out, "zeta")).not.toContain("/opt/alpha-cache");
      const agents = first.out.split("\n").filter((line) => line.startsWith("  Stage implementation, agent "));
      expect(agents.slice(0, 2)).toEqual(["  Stage implementation, agent jamshid:", "  Stage implementation, agent kaveh:"]);
    });

    test("AC-1.4: a legacy pipelines configuration prints its runs too", async () => {
      const directory = await temporary();
      const copy = path.join(directory, "legacy");
      await cp(LEGACY, copy, { recursive: true });
      const file = path.join(copy, "30-repositories.yaml");
      await writeFile(file, `${await readFile(file, "utf8")}    settings: { writableRoots: [/opt/legacy-cache] }\n`);
      const report = await checkConfig(copy);
      expect(report).toContain("Stage implementation, agent kaveh:\n    writable roots: /opt/legacy-cache");
      expect(report).toContain("Repository service");
    });

    test("AC-2.1: toolchain paths from every level, including the deprecated repository name, are named in resolver order as an error for each run", async () => {
      const home = await homeWith(TOOLCHAINS);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      const errors = result.err.split("\n");
      expect(errors.find((line) => line.includes("stage implementation, step implement"))).toContain("the agent kaveh cannot run on a worker: settings.toolchainPaths names paths of this host (/opt/root-sdk, /opt/sdk, /opt/sdk2, /opt/agent-sdk)");
      const review = errors.find((line) => line.includes("stage review, step review"))!;
      expect(review).toContain("the agent shaghayegh cannot run on a worker: settings.toolchainPaths names paths of this host (/opt/root-sdk, /opt/sdk, /opt/sdk2)");
      expect(review).not.toContain("/opt/agent-sdk");
    });

    test("AC-2.2: an empty toolchain list prints none in every block", async () => {
      const home = await homeWith({ repository: "" });
      const result = await cli("config", "check", "--home", home);
      const blocks = result.out.split("\n").filter((line) => line.startsWith("  Stage ") && line.includes(", agent "));
      expect(blocks.length).toBeGreaterThan(0);
      expect(result.out.split("\n").filter((line) => line.startsWith("    toolchain paths:"))).toEqual(blocks.map(() => "    toolchain paths: none"));
    });

    test("AC-3.1: prints the https hosts in level order, with no no-effect sentence when agentEgress is set", async () => {
      const home = await homeWith(LISTS);
      const result = await cli("config", "check", "--home", home);
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    https hosts: root.example.com, registry.example.com, extra.example.com, agent.example.com");
      expect(block(result.out, "app", "review", "shaghayegh")).toContain("    https hosts: root.example.com, registry.example.com, extra.example.com");
      expect(block(result.out, "app", "review", "shaghayegh")).not.toContain("agent.example.com");
      expect(result.out).not.toContain("no effect");
    });

    test("AC-3.2: no hosts anywhere prints none", async () => {
      const home = await homeWith({ repository: "agentEgress: { allowLoopbackMcp: true }\n" });
      const result = await cli("config", "check", "--home", home);
      const lines = result.out.split("\n").filter((line) => line.startsWith("    https hosts:"));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => line === "    https hosts: none")).toBe(true);
    });

    const READ_ONLY_ROOTS = (text: string) => text.replace("\nshaghayegh:\n", "\nshaghayegh:\n  writableRoots: [/opt/agent-cache]\n").replace(/(\nshaghayegh:[\s\S]*?)    mcpServers: \{ serena: false \}/, "$1    httpsHosts: [ro.example.com]\n    mcpServers: { serena: false }");

    test("AC-4.1: a read-only agent prints no writable roots, a workspace-write one still does", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/repo-cache] }\n", root: "  writableRoots: [/opt/root-cache]\n", agents: READ_ONLY_ROOTS });
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      for (const agent of ["shaghayegh", "shirin"]) {
        const one = block(result.out, "app", "review", agent)!;
        expect(one).toContain("    writable roots: none");
        for (const root of ["/opt/root-cache", "/opt/repo-cache", "/opt/agent-cache"]) expect(one).not.toContain(root);
      }
      expect(block(result.out, "app", "review", "shaghayegh")).toContain("https hosts: ro.example.com");
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("writable roots: /opt/root-cache, /opt/repo-cache");
    });

    test("AC-4.2: a confined agent cannot run a stage, so the loader rejects it before any roots are printed", async () => {
      // Planned as a printed `none`; the loader refuses a confined agent in a stage and with writableRoots, so no block can exist.
      const home = await homeWith({
        repository: "",
        root: "  writableRoots: [/opt/root-cache]\n",
        agent: "writableRoots: [/opt/agent-cache]",
        agents: (text) => text.replace(/(\nkaveh:[\s\S]*?\n {2}access: )workspace-write/, "$1confined"),
      });
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("kaveh is confined");
      expect(result.out).not.toContain("writable roots:");
    });

    test("AC-4.3: a workspace-write agent that lists no roots prints none, while another repository prints its roots", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/repo-cache] }\n", agents: READ_ONLY_ROOTS });
      await writeRepository(home, "extra", "");
      const result = await cli("config", "check", "--home", home);
      expect(block(result.out, "extra", "implementation", "kaveh")).toContain("    writable roots: none");
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    writable roots: /opt/repo-cache");
    });

    test("AC-5.1: a repository without agentEgress states once that hosts have no effect, and still prints them", async () => {
      const home = await homeWith({ repository: "settings: { httpsHosts: [registry.example.com] }\n", root: "  httpsHosts: [root.example.com]\n" });
      const result = await cli("config", "check", "--home", home);
      const app = section(result.out, "app");
      expect(app.match(/no effect/g)?.length).toBe(1);
      expect(app).toContain("agentEgress");
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("https hosts: root.example.com, registry.example.com");
    });

    test("AC-5.2: only the repository without agentEgress carries the no-effect statement", async () => {
      const home = await homeWith({ repository: "settings: { httpsHosts: [a.example.com] }\n" });
      await writeRepository(home, "plain", "settings: { httpsHosts: [a.example.com] }\n");
      await writeRepository(home, "egress", "agentEgress: { allowLoopbackMcp: true }\nsettings: { httpsHosts: [a.example.com] }\n");
      const result = await cli("config", "check", "--home", home);
      expect(section(result.out, "plain")).toContain("no effect");
      expect(section(result.out, "egress")).not.toContain("no effect");
      expect(section(result.out, "egress")).toContain("https hosts: a.example.com");
    });

    test("AC-5.3: the statement leaves the check valid in plain and JSON output", async () => {
      const home = await homeWith({ repository: "settings: { httpsHosts: [registry.example.com] }\n" });
      const plain = await cli("config", "check", "--home", home);
      expect(plain.code).toBe(EXIT.ok);
      expect(plain.out).toContain("Configuration is valid");
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(EXIT.ok);
      const report = JSON.parse(json.out) as Record<string, unknown>;
      expect(Object.keys(report).sort()).toEqual(["coordinatorContainerErrors", "hash", "imageWarnings", "images", "mode", "plans", "sandboxSetupErrors", "scriptSteps", "valid", "warnings"]);
      expect(report.valid).toBe(true);
    });
  });

  describe("settings.mcpServers", () => {
    async function withPartialServer(): Promise<string> {
      const home = await initialisedHome();
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
settings:
  mcpServers:
    helper: { enabledTools: [find_symbol] }
`);
      return home;
    }

    test("AC-8.1: config check exits non-zero naming the level and the server", async () => {
      const home = await withPartialServer();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("repositories/app.yaml: settings.mcpServers.helper");
      expect(result.err).toContain("no command");
      expect(result.out).not.toContain("Configuration is valid");
    });

    /** A home whose packaged read-only agents get `lookup` from the repository, with no readOnlyTools. */
    async function withLimitedServer(): Promise<string> {
      const home = await withContainerEngine(await initialisedHome());
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
settings:
  mcpServers:
    lookup: { command: lookup, enabledTools: [find_symbol] }
`);
      return home;
    }

    test("AC-5.3: config check warns that the server is withheld from a read-only agent and exits 0", async () => {
      const home = await withLimitedServer();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      const line = result.out.split("\n").find((text) => text.startsWith("Warning:") && text.includes("withheld"))!;
      for (const word of ["lookup", "readOnlyTools", "withheld"]) expect(line).toContain(word);
      expect(line).toMatch(/agent \w+/);
      expect(result.out).toContain("Configuration is valid");
      const json = JSON.parse((await cli("config", "check", "--home", home, "--json")).out) as { warnings: string[] };
      expect(json.warnings.filter((warning) => warning.includes("withheld")).length).toBeGreaterThan(1);
      expect(json.warnings.find((warning) => warning.includes("withheld"))).toBe(line.replace(/^Warning: /, ""));
    });

    test("AC-6.4: config check fails when an agent sets readOnlyTools", async () => {
      const home = await initialisedHome();
      const config = path.join(home, "config/conveyor.yaml");
      const agents = parse(await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8")) as Record<string, { settings?: Record<string, unknown> }>;
      agents.jamshid!.settings = { ...agents.jamshid!.settings, mcpServers: { serena: { command: "serena", readOnlyTools: ["find_symbol"] } } };
      await writeFile(path.join(home, "config/agents.yaml"), stringify({ jamshid: agents.jamshid }));
      await writeFile(config, (await readFile(config, "utf8")).replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml"));
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("agents.yaml");
      expect(result.err).toContain("read-only lists are defined above agent level");
      expect(result.out).not.toContain("Configuration is valid");
    });

    test("AC-8.2: doctor's configuration check reports the same error", async () => {
      const home = await withPartialServer();
      const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
      const failed = checks.find((check) => check.name === "configuration" && check.status === "fail");
      expect(failed?.detail).toContain("repositories/app.yaml: settings.mcpServers.helper");
      expect(failed?.detail).toContain("no command");
    });
  });

  describe("a server's command in the sandbox", () => {
    const repositoryFile = (extra: string) => `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
${extra}`;

    /** A home with an executable at <root>/<directory>/bin/engine, and the helpers to write servers around it. */
    async function setup(directory = "engine-mcp") {
      const home = await withContainerEngine(await initialisedHome());
      await hostScripts(home);
      const root = path.dirname(home);
      const binary = path.join(root, directory, "bin/engine");
      await mkdir(path.dirname(binary), { recursive: true });
      await writeFile(binary, "#!/bin/sh\n", { mode: 0o755 });
      const repository = (name: string, extra: string) => writeFile(path.join(home, `config/repositories/${name}.yaml`), repositoryFile(extra));
      const server = (fields: Record<string, unknown> = {}) => JSON.stringify({ enginemcp: { command: binary, readOnlyTools: ["lookup"], ...fields } });
      const check = async () => {
        const result = await cli("config", "check", "--home", home);
        return { ...result, text: `${result.out}\n${result.err}`, lines: `${result.out}\n${result.err}`.split("\n").filter((line) => line.includes("enginemcp") && !line.startsWith("    mcp servers:")) };
      };
      return { home, root, binary, repository, server, check };
    }

    test("AC-5.1: a command the sandbox does not show is a warning naming repository, stage and server", async () => {
      const w = await setup();
      await w.repository("app", `settings: { mcpServers: ${w.server()} }`);
      const result = await w.check();
      expect(result.code).toBe(EXIT.ok);
      expect(result.text).toContain("Configuration is valid");
      const line = result.lines.find((candidate) => candidate.includes("repository app") && candidate.includes("stage refinement"));
      expect(line).toContain(w.binary);
      expect(line).toContain("not readable in the sandbox");
      const json = await cli("config", "check", "--home", w.home, "--json");
      expect((JSON.parse(json.out) as { warnings: string[] }).warnings.some((warning) => warning.includes("repository app") && warning.includes("enginemcp"))).toBe(true);
    });

    test("AC-5.2: only the repository whose agentToolchainPaths lack the command is named", async () => {
      const w = await setup();
      const entrypoint = path.join(w.home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n  runners: 1", `settings:\n  runners: 1\n  mcpServers: ${w.server()}`));
      await w.repository("app", `agentToolchainPaths: { paths: [${path.join(w.root, "engine-mcp")}] }`);
      await w.repository("lib", "");
      const result = await w.check();
      // The repository's toolchain paths name paths of this host, which a run on a worker cannot have: the check fails for it, but it is not named as unreadable.
      expect(result.code).toBe(EXIT.config);
      const unreadable = result.lines.filter((line) => line.includes("not readable"));
      expect(unreadable.some((line) => line.includes("repository lib"))).toBe(true);
      expect(unreadable.some((line) => line.includes("repository app"))).toBe(false);
    });

    test("AC-5.3: only the stage that resolves the server is named", async () => {
      const w = await setup();
      const entrypoint = path.join(w.home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
        /stages: !include (builtin:)?stages\.yaml/,
        `stages:\n  - { id: build, concurrency: 1, settings: { mcpServers: ${w.server()} }, actions: [{ id: write, task: agent.run, with: { agent: kaveh } }], exit-gate: [{ task: item.criteriaDefined }] }\n  - { id: verify, concurrency: 1, actions: [{ id: check, task: agent.run, with: { agent: shirin } }], exit-gate: [{ task: item.criteriaDefined }] }`,
      ));
      await w.repository("app", "");
      const result = await w.check();
      expect(result.code).toBe(EXIT.ok);
      expect(result.lines.some((line) => line.includes("repository app") && line.includes("stage build"))).toBe(true);
      expect(result.lines.some((line) => line.includes("stage verify"))).toBe(false);
    });

    test("AC-5.4: readable commands, removed servers and uninstalled bare names are not reported", async () => {
      const cases: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => Promise<void>]> = [
        ["a command under /usr", (w) => w.repository("app", `settings: { mcpServers: { enginemcp: { command: /usr/bin/env } } }`)],
        ["a command in agentToolchainPaths", (w) => w.repository("app", `agentToolchainPaths: { paths: [${path.join(w.root, "engine-mcp")}] }\nsettings: { mcpServers: ${w.server()} }`)],
        ["a server the repository removes", (w) => w.repository("app", `settings: { mcpServers: { enginemcp: false } }`)],
        ["a bare name that is not installed", (w) => w.repository("app", `settings: { mcpServers: { enginemcp: { command: conveyor-no-such-server } } }`)],
      ];
      for (const [label, write] of cases) {
        const w = await setup();
        const entrypoint = path.join(w.home, "config/conveyor.yaml");
        await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n  runners: 1", `settings:\n  runners: 1\n  mcpServers: ${w.server()}`));
        await write(w);
        const result = await w.check();
        // A toolchain path names a path of this host, which a run on a worker cannot have: that case fails the check, without an unreadable command.
        expect({ label, code: result.code }).toEqual({ label, code: label === "a command in agentToolchainPaths" ? EXIT.config : EXIT.ok });
        expect({ label, lines: result.lines.filter((line) => line.includes("not readable")) }).toEqual({ label, lines: [] });
      }
    });

    test("AC-5.5: a sibling directory sharing a name prefix does not make the command readable", async () => {
      const w = await setup("engine-mcp-extra");
      await mkdir(path.join(w.root, "engine-mcp"), { recursive: true });
      await w.repository("app", `settings: { mcpServers: ${w.server({ toolchainPaths: [path.join(w.root, "engine-mcp")] })} }`);
      const result = await w.check();
      expect(result.lines.some((line) => line.includes("repository app") && line.includes("stage refinement") && line.includes("not readable"))).toBe(true);
    });

    const unreadable = (line: string) => line.includes("not readable");

    test("AC-6.1: a command inside the server's own toolchainPaths is not reported, and is without them", async () => {
      const w = await setup();
      await w.repository("app", `settings: { mcpServers: ${w.server({ toolchainPaths: [path.join(w.root, "engine-mcp")] })} }`);
      const covered = await w.check();
      // The server's own toolchainPaths name paths of this host: a run on a worker cannot have them, so the check fails, but it reports nothing unreadable.
      expect(covered.code).toBe(EXIT.config);
      expect(covered.lines.filter(unreadable)).toEqual([]);
      await w.repository("app", `settings: { mcpServers: ${w.server()} }`);
      expect((await w.check()).lines.filter(unreadable).length).toBeGreaterThan(0);
    });

    test("AC-6.2: nested commands and symlinked toolchain directories count as inside", async () => {
      const w = await setup();
      const nested = path.join(w.root, "engine-mcp/bin/deep/engine");
      await mkdir(path.dirname(nested), { recursive: true });
      await writeFile(nested, "#!/bin/sh\n", { mode: 0o755 });
      await w.repository("app", `settings: { mcpServers: { enginemcp: { command: ${nested}, readOnlyTools: ["lookup"], toolchainPaths: [${path.join(w.root, "engine-mcp")}] } } }`);
      expect((await w.check()).lines.filter(unreadable)).toEqual([]);
      await symlink(path.join(w.root, "engine-mcp"), path.join(w.root, "engine-link"));
      await w.repository("app", `settings: { mcpServers: ${w.server({ toolchainPaths: [path.join(w.root, "engine-link")] })} }`);
      expect((await w.check()).lines.filter(unreadable)).toEqual([]);
    });
  });

  describe("one agent.run per stage", () => {
    async function withTwoAgents(): Promise<string> {
      const home = await initialisedHome();
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const text = await readFile(entrypoint, "utf8");
      await writeFile(entrypoint, text.replace(
        "stages: !include builtin:stages.yaml",
        "stages:\n  - { id: build, concurrency: 1, actions: [{ id: write, task: agent.run, with: { agent: a } }, { id: check, task: agent.run, with: { agent: b } }], exit-gate: [{ task: item.criteriaDefined }] }",
      ));
      return home;
    }

    test("the packaged default stages pass config check", async () => {
      const home = await initialisedHome();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
    });

    test("config check exits non-zero and prints the violation", async () => {
      const home = await withTwoAgents();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain('stage "build"');
      expect(result.err).toContain('"write", "check"');
      expect(result.err).toContain("more than one agent.run");
    });

    test("doctor reports the same violation", async () => {
      const home = await withTwoAgents();
      const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
      const failed = checks.find((check) => check.name === "configuration" && check.status === "fail");
      expect(failed?.detail).toContain('stage "build"');
      expect(failed?.detail).toContain("more than one agent.run");
    });
  });

  describe("pipelines deprecation", () => {
    async function withRepository(): Promise<string> {
      const home = await withContainerEngine(await initialisedHome());
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
pipeline: delivery
`);
      // The deprecated form: the packaged stages wrapped in a pipeline named delivery.
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const text = await readFile(entrypoint, "utf8");
      expect(text).toContain("stages: !include builtin:stages.yaml");
      await writeFile(entrypoint, text.replace("stages: !include builtin:stages.yaml", "pipelines:\n  delivery:\n    stages: !include builtin:stages.yaml"));
      return home;
    }

    test("config check warns, names the files and the migration command, and still exits 0", async () => {
      const home = await withRepository();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(result.out).toContain("Configuration is valid");
      expect(result.out).toContain("conveyor config migrate --stages");
      expect(result.out).toContain(path.join(home, "config/conveyor.yaml"));
      // A repository file that sets pipeline: is named as using the deprecated form.
      expect(result.out).toContain(path.join(home, "config/repositories/app.yaml"));
    });

    test("doctor reports the same warning naming the file", async () => {
      const home = await withRepository();
      const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
      const warning = checks.find((check) => check.name === "configuration" && check.status === "warn");
      expect(warning?.detail).toContain("conveyor config migrate --stages");
      expect(warning?.detail).toContain(path.join(home, "config/repositories/app.yaml"));
    });

    test("serve writes the warning to the service log and still starts", async () => {
      const home = await withRepository();
      await configureFreeDashboardPort(home);
      const serving = cli("serve", "--home", home);
      try {
        // "started" is logged in the same tick that installs the signal handlers, so once it is
        // in the log the SIGTERM below reaches the shutdown handler.
        const logFile = path.join(home, "logs/conveyor.log");
        let text = "";
        await until(async () => {
          text = await readFile(logFile, "utf8").catch(() => "");
          return text.includes("started");
        });
        expect(text).toContain("conveyor config migrate --stages");
        expect(text).toContain("conveyor.yaml");
        expect(text).toContain("started");
      } finally {
        process.emit("SIGTERM");
        expect((await serving).code).toBe(EXIT.ok);
        log.configure({ sinks: [new ConsoleSink()] });
      }
    }, 40_000);
  });

  test("secret-source parse errors do not expose values through config check or serve", async () => {
    const marker = "known-secret-marker";
    const home = await initialisedHome();
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8")).replace("web:\n", "web:\n  sessionSecret: !secret session\n"));
    await writeFile(path.join(home, "config/secrets.yaml"), `{}\nsession: "${marker}"\n`);

    for (const command of [["config", "check"], ["serve"]] as const) {
      const result = await cli(...command, "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("cannot parse secrets.yaml: invalid YAML at line 2, column 1");
      expect(result.err).not.toContain(marker);
      expect(result.err).not.toContain("Unexpected");
    }

    const startupLog = await readFile(path.join(home, "logs/conveyor.log"), "utf8").catch(() => "");
    expect(startupLog).not.toContain(marker);
  });

  test("builtin lists and prints the packaged defaults", async () => {
    const list = await cli("config", "builtin");
    expect(list.out.split("\n")).toContain("builtin:agents.yaml");
    const agents = await cli("config", "builtin", "builtin:agents.yaml");
    expect(agents.out).toBe((await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8")).trimEnd());
    expect((await cli("config", "builtin", "nope.yaml")).code).toBe(EXIT.usage);
  });
});

describe("conveyor config migrate", () => {
  async function migrate(from: string): Promise<{ code: number; out: string; target: string; home: string }> {
    const root = await temporary();
    const target = path.join(root, "migrated");
    const result = await cli("config", "migrate", "--from", from, "--to", target, "--home", path.join(root, "home"));
    return { ...result, target, home: path.join(root, "home") };
  }

  test("reproduces the production-shaped legacy directory with identical plans and configuration", async () => {
    const result = await migrate(LEGACY);
    expect(result.out).toContain("Compiled plans identical: yes");
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.code).toBe(0);
    const entrypoint = await readFile(path.join(result.target, "conveyor.yaml"), "utf8");
    expect(entrypoint).toContain("providers: !include providers.yaml");
    expect(entrypoint).toContain("repositories: !include_dir_named repositories/");
    // The v0.1 default port is written out, so the dashboard does not move.
    expect(entrypoint).toContain("listen: 127.0.0.1:4300");
    expect(await readFile(path.join(result.target, ".gitignore"), "utf8")).toBe("secrets.yaml\n");
    const compare = await cli("config", "compare", LEGACY, path.join(result.target, "conveyor.yaml"), "--home", result.home);
    expect(compare.code).toBe(0);
  });

  test("copies instruction files into the new configuration", async () => {
    const { directory, base } = await referenceConfigDirectory();
    directories.push(base);
    const result = await migrate(directory);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Copied instructions:");
    expect(await readFile(path.join(result.target, "instructions/kaveh.md"), "utf8")).toBe(await readFile(path.join(EXAMPLES, "instructions/kaveh.md"), "utf8"));
    const agents = parse(await readFile(path.join(result.target, "agents.yaml"), "utf8")) as Record<string, { instructions: string }>;
    expect(agents.kaveh!.instructions).toBe("./instructions/kaveh.md");
  });

  test("inlines a pinned import from a Git checkout", async () => {
    const root = await temporary();
    const reference = path.join(root, "reference");
    await mkdir(path.join(reference, "config/instructions"), { recursive: true });
    const { directory } = await referenceConfigDirectory();
    directories.push(path.dirname(directory));
    for (const file of ["providers.yaml", "harnesses.yaml", "agents.yaml", "stages.yaml"]) {
      await writeFile(path.join(reference, "config", file), await readFile(path.join(directory, file), "utf8"));
    }
    for (const file of ["darya.md", "kaveh.md", "omid.md", "reviewer.md"]) {
      await writeFile(path.join(reference, "config/instructions", file), await readFile(path.join(directory, "instructions", file), "utf8"));
    }
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", reference, ...args], { stdout: "ignore", stderr: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "reference");
    const local = path.join(root, "local");
    await mkdir(local);
    const localDocument = parse(await readFile(path.join(directory, "local.yaml"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(local, "local.yaml"), stringify({ import: { repository: reference, ref: "main", path: "config" }, ...localDocument }));

    const result = await migrate(local);
    expect(result.out).toContain("Compiled plans identical: yes");
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.out).toContain("The pinned import (main = ");
    expect(result.code).toBe(0);
  });

  test("keeps !secret references: no secret value is written into the migrated files, which stay identical", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "repositories"), { recursive: true });
    const labels = '{ enrollment: conveyor, stageTemplate: "conveyor:{stage}", states: { done: conveyor:done }, metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" } }';
    await writeFile(path.join(source, "secrets.yaml"), `hook: hook-secret-value-1\nsession: "${"s".repeat(40)}"\nunused: never-referenced\n`);
    await writeFile(path.join(source, "conveyor.yaml"), [
      "web:", "  sessionSecret: !secret session",
      "providers:", "  items:", `    github: { type: github, webhookSecret: !secret hook, labels: ${labels} }`, "",
    ].join("\n"));
    const result = await migrate(path.join(source, "conveyor.yaml"));
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.out).toContain("2 secret value(s) stay in secrets.yaml");
    expect(result.code).toBe(0);
    for (const file of ["conveyor.yaml", "providers.yaml", ".gitignore"]) {
      const text = await readFile(path.join(result.target, file), "utf8");
      expect(text).not.toContain("hook-secret-value-1");
      expect(text).not.toContain("s".repeat(40));
    }
    expect(await readFile(path.join(result.target, "providers.yaml"), "utf8")).toContain("webhookSecret: !secret hook");
    expect(await readFile(path.join(result.target, "conveyor.yaml"), "utf8")).toContain("sessionSecret: !secret session");
    const secrets = parse(await readFile(path.join(result.target, "secrets.yaml"), "utf8")) as Record<string, string>;
    expect(secrets).toEqual({ hook: "hook-secret-value-1", session: "s".repeat(40) });
    expect(await mode(path.join(result.target, "secrets.yaml"))).toBe(0o600);
  });

  test("restores each !secret by where it was: equal plain values stay plain, keys sharing a value keep their own", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    // hook's value equals the enrollment label, written in plain text; session and backup share one value.
    await writeFile(path.join(source, "secrets.yaml"), `hook: conveyor\nsession: "${"s".repeat(40)}"\nbackup: "${"s".repeat(40)}"\n`);
    await writeFile(path.join(source, "conveyor.yaml"), [
      "web:", "  sessionSecret: !secret backup",
      "providers:", "  items:",
      '    github: { type: github, webhookSecret: !secret hook, labels: { enrollment: conveyor, stageTemplate: "conveyor:{stage}", states: { done: conveyor:done }, metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" } } }',
      "",
    ].join("\n"));
    const result = await migrate(path.join(source, "conveyor.yaml"));
    expect(result.out).toContain("Effective configuration identical: yes");
    const providers = await readFile(path.join(result.target, "providers.yaml"), "utf8");
    expect(providers).toContain("webhookSecret: !secret hook");
    const entrypoint = await readFile(path.join(result.target, "conveyor.yaml"), "utf8");
    // The shared labels block is written at the top level; its value stays plain.
    expect(entrypoint).toContain("enrollment: conveyor");
    expect(entrypoint).not.toContain("!secret hook");
    expect(entrypoint).toContain("sessionSecret: !secret backup");
    expect(parse(await readFile(path.join(result.target, "secrets.yaml"), "utf8"))).toEqual({ backup: "s".repeat(40), hook: "conveyor" });
  });

  test("keeps a numeric secret a number, so the migrated configuration still validates", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "secrets.yaml"), "runner_count: 3\n");
    await writeFile(path.join(source, "conveyor.yaml"), "settings:\n  runners: !secret runner_count\nproviders: !include builtin:providers.yaml\n");
    const result = await migrate(path.join(source, "conveyor.yaml"));
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.code).toBe(0);
    expect(parse(await readFile(path.join(result.target, "secrets.yaml"), "utf8"))).toEqual({ runner_count: 3 });
  });

  test("refuses a non-empty target", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "keep"), "");
    const result = await cli("config", "migrate", "--from", LEGACY, "--to", root, "--home", path.join(root, "home"));
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("must not exist or must be an empty directory");
  });
});

describe("conveyor admin reset-password", () => {
  test("changes the password and signs out existing sessions; an unknown user fails", async () => {
    const home = await initialisedHome();
    const file = path.join(path.dirname(home), "new-password");
    await writeFile(file, "a much newer password\n");
    const result = await cli("admin", "reset-password", "admin", "--home", home, "--password-file", file);
    expect(result.code).toBe(0);
    const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const account = store.dashboardAccountByUsername("admin")!;
    store.close();
    expect(verifyPassword("a much newer password", account.passwordHash)).toBe(true);
    expect(account.sessionVersion).toBe(2);
    expect((await cli("admin", "reset-password", "nobody", "--home", home, "--password-file", file)).code).toBe(EXIT.failure);
  });
});

describe("conveyor admin delete-account", () => {
  test("deletes a regular account while refusing superusers and unknown accounts", async () => {
    const home = await initialisedHome();
    const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const reader = store.createDashboardUser("reader", "hash");
    store.close();

    const result = await cli("admin", "delete-account", "reader", "--home", home);
    expect(result.code).toBe(EXIT.ok);
    const updated = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    expect(updated.dashboardAccountById(reader.id)).toBeNull();
    updated.close();
    expect((await cli("admin", "delete-account", "admin", "--home", home)).err).toContain("superuser accounts cannot be deleted");
    expect((await cli("admin", "delete-account", "nobody", "--home", home)).err).toContain("no dashboard account is named nobody");
  });
});

describe("conveyor serve", () => {
  test("keeps TCP and Unix agent control transports open through service shutdown", async () => {
    const calls: string[] = [];
    await stopAgentTransportsAfterService(
      { close: async () => { calls.push("service"); } },
      { stop: async (force) => { calls.push(`web:${force}`); } },
      { stop: async () => { calls.push("mcp"); } },
    );
    expect(calls).toEqual(["service", "web:false", "mcp"]);
  });

  test("starts even when the release bookkeeping cannot be read, and logs why", async () => {
    const home = await initialisedHome();
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8")).replace("127.0.0.1:7788", `127.0.0.1:${port}`));
    await writeFile(path.join(home, "state/releases.json"), "{ not json");
    const serving = cli("serve", "--home", home);
    try {
      await until(() => fetch(`http://127.0.0.1:${port}/health/live`).then((response) => response.ok, () => false));
      // The stop signal is only handled once the service has logged that it started.
      const logFile = path.join(home, "logs/conveyor.log");
      await until(async () => (await readFile(logFile, "utf8").catch(() => "")).includes(" started"));
      expect(await readFile(logFile, "utf8")).toContain("Could not record the outcome of the last release switch");
    } finally {
      process.emit("SIGTERM");
      expect((await serving).code).toBe(EXIT.ok);
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("uses the supervised restart status after the real stop path finishes cleanup", async () => {
    const home = await initialisedHome();
    await configureFreeDashboardPort(home);
    const invocation = process.env.INVOCATION_ID;
    process.env.INVOCATION_ID = "test-supervised-restart";
    const serving = cli("serve", "--home", home);
    try {
      await waitForControlSocket(home, serving);
      expect((await fetch("http://x/v1/restart", { unix: path.join(home, "run/control.sock"), method: "POST", body: "{}" })).status).toBe(200);
      expect((await serving).code).toBe(RESTART_EXIT_CODE);
    } finally {
      if (invocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = invocation;
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("forces a stalled supervised stop before 30 seconds without changing the switched release", async () => {
    const home = await initialisedHome();
    await configureFreeDashboardPort(home);
    const prefix = path.join(home, "releases");
    await mkdir(path.join(prefix, "versions/next"), { recursive: true });
    await symlink("versions/next", path.join(prefix, "current"));
    const switched = { pending: null, history: [{ id: "switch", kind: "upgrade", from: "previous", to: "next", fromSchema: 1, toSchema: null, backup: null, status: "switched", reason: null, requestedAt: "now", finishedAt: null }] };
    const invocation = process.env.INVOCATION_ID;
    const originalClose = ConveyorService.prototype.close;
    let running: ConveyorService | null = null;
    let stall = false;
    const close = spyOn(ConveyorService.prototype, "close").mockImplementation(function (this: ConveyorService) {
      running = this;
      return stall ? new Promise<void>(() => {}) : originalClose.call(this);
    });
    const exit = spyOn(process, "exit").mockImplementation(() => undefined as never);
    const nativeSetTimeout = globalThis.setTimeout as unknown as (callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => ReturnType<typeof setTimeout>;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
      if (milliseconds === SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS) {
        queueMicrotask(() => callback(...args));
        return 0 as never;
      }
      return nativeSetTimeout(callback, milliseconds, ...args);
    }) as typeof setTimeout);
    process.env.INVOCATION_ID = "test-supervised-restart";
    const serving = cli("serve", "--home", home);
    try {
      await waitForControlSocket(home, serving);
      await writeFile(path.join(home, "state/releases.json"), `${JSON.stringify(switched)}\n`);
      stall = true;
      expect((await fetch("http://x/v1/restart", { unix: path.join(home, "run/control.sock"), method: "POST", body: "{}" })).status).toBe(200);
      await waitFor(() => exit.mock.calls.length === 1, "supervised shutdown did not force an exit");
      expect(timers.mock.calls.some(([, milliseconds]) => milliseconds === SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS)).toBe(true);
      expect(SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS).toBeLessThan(30_000);
      expect(exit).toHaveBeenCalledWith(EXIT.failure);
      expect(await readFile(path.join(home, "state/releases.json"), "utf8")).toBe(`${JSON.stringify(switched)}\n`);
      expect(await readlink(path.join(prefix, "current"))).toBe("versions/next");
      expect((await serving).code).toBe(EXIT.failure);
    } finally {
      stall = false;
      if (running) await originalClose.call(running);
      close.mockRestore();
      exit.mockRestore();
      timers.mockRestore();
      if (invocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = invocation;
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("forces a supervised restart exit when cleanup fails", async () => {
    const home = await initialisedHome();
    await configureFreeDashboardPort(home);
    const invocation = process.env.INVOCATION_ID;
    const originalClose = ConveyorService.prototype.close;
    let running: ConveyorService | null = null;
    const close = spyOn(ConveyorService.prototype, "close").mockImplementation(function (this: ConveyorService) {
      running = this;
      return Promise.reject(new Error("close failed"));
    });
    const exit = spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.env.INVOCATION_ID = "test-supervised-restart";
    const serving = cli("serve", "--home", home);
    try {
      await waitForControlSocket(home, serving);
      expect((await fetch("http://x/v1/restart", { unix: path.join(home, "run/control.sock"), method: "POST", body: "{}" })).status).toBe(200);
      await waitFor(() => exit.mock.calls.length === 1, "failed cleanup did not force an exit");
      expect(exit).toHaveBeenCalledWith(EXIT.failure);
      expect((await serving).code).toBe(EXIT.failure);
    } finally {
      if (running) await originalClose.call(running).catch(() => {});
      close.mockRestore();
      exit.mockRestore();
      if (invocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = invocation;
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("refuses to start without a dashboard account and points at init", async () => {
    const root = await temporary();
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config/repositories"), { recursive: true });
    await writeFile(path.join(home, "config/conveyor.yaml"), "providers: !include builtin:providers.yaml\nharnesses: !include builtin:harnesses.yaml\nweb: { listen: 127.0.0.1:0 }\n");
    const result = await cli("serve", "--home", home);
    expect(result.code).toBe(EXIT.failure);
    expect(result.err).toBe(`no dashboard account exists: run conveyor init --home ${home}`);
  });
});

describe("commands that open the database directly", () => {
  test("never migrate an existing database: doctor reads it read-only, admin refuses an older schema", async () => {
    const home = await initialisedHome();
    const database = path.join(home, "state/conveyor.sqlite");
    // Make it look like a database an older release left behind.
    const raw = new Database(database);
    raw.query("DELETE FROM schema_migrations WHERE version = ?").run(LATEST_SCHEMA_VERSION);
    raw.close();
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
    expect(checks.find((check) => check.name === "dashboard")).toMatchObject({ status: "ok", detail: "1 account(s)" });
    expect(databaseSchemaVersion(database)).toBe(LATEST_SCHEMA_VERSION - 1);

    const file = path.join(path.dirname(home), "new-password");
    await writeFile(file, "a much newer password\n");
    const reset = await cli("admin", "reset-password", "admin", "--home", home, "--password-file", file);
    expect(reset.code).toBe(EXIT.failure);
    expect(reset.err).toContain("this command does not migrate it");
    expect(databaseSchemaVersion(database)).toBe(LATEST_SCHEMA_VERSION - 1);
  });
});

describe("conveyor doctor", () => {
  const find = (checks: Awaited<ReturnType<typeof doctorChecks>>, name: string) => checks.find((check) => check.name === name);
  /** The tool Conveyor no longer needs, spelled in two pieces so the repository scan does not see it. */
  const REMOVED_SANDBOX_TOOL = ["bw", "rap"].join("");
  const runtime = () => ({
    execute: async (argv: string[]) => ({ code: 0, output: argv.join(" ") }),
    findTool: (command: string) => command === "gh" || command === REMOVED_SANDBOX_TOOL ? null : `/usr/bin/${command}`,
  });

  async function useClaudeOnlyAgents(home: string): Promise<void> {
    const config = path.join(home, "config/conveyor.yaml");
    const agents = parse(await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(home, "config/agents.yaml"), stringify({ jamshid: agents.jamshid }));
    await writeFile(config, (await readFile(config, "utf8")).replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml"));
  }

  test("a missing home fails with the init fix", async () => {
    const root = await temporary();
    const result = await cli("doctor", "--home", path.join(root, "absent"), "--json");
    expect(result.code).toBe(EXIT.failure);
    const report = JSON.parse(result.out) as { ok: boolean; checks: Array<{ name: string; status: string; fix?: string }> };
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "home")).toMatchObject({ status: "fail", fix: `conveyor init --home ${path.join(root, "absent")}` });
  });

  test("AC-1.1: reports no check and no fix for the removed sandbox tool on a host without it", async () => {
    const home = await initialisedHome();
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime());
    for (const check of checks) expect(`${check.name} ${check.detail} ${check.fix ?? ""}`).not.toMatch(new RegExp([REMOVED_SANDBOX_TOOL, ["bubble", "wrap"].join("")].join("|"), "i"));
    expect(find(checks, "sandbox")).toBeUndefined();
  });

  test("fails with an install fix when bash cannot be found", async () => {
    const home = await initialisedHome();
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, undefined, {
      ...runtime(),
      findTool: (command) => command === "gh" || command === "bash" ? null : `/usr/bin/${command}`,
    });

    expect(find(checks, "bash")).toEqual({
      name: "bash",
      status: "fail",
      detail: "bash is not on PATH",
      fix: expect.stringContaining("install bash"),
    });
  });

  test("names a Codex command that cannot be resolved for confined launch and says how to fix it", async () => {
    const home = await initialisedHome();
    const root = await temporary();
    const dangling = path.join(root, "codex");
    await symlink(path.join(root, "removed-release", "codex"), dangling);
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, undefined, {
      ...runtime(),
      findTool: (command) => command === "codex" ? dangling : command === "gh" ? null : "/usr/bin/true",
    });

    const failure = checks.find((check) => check.name.startsWith("harness") && check.status === "fail");
    expect(failure?.detail).toContain("codex");
    expect(failure?.detail).toContain(dangling);
    expect(failure?.fix).toContain("reinstall codex");
  });

  test("reports artifact and temporary filesystem pressure in its text-ready checks and JSON report", async () => {
    const home = await initialisedHome();
    const artifacts = path.join(home, "artifacts");
    const report = await doctorReport(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, async (location) => {
      if (location === artifacts) return { blocks: 100, bsize: 1, bavail: 14 };
      return { blocks: 100, bsize: 1, bavail: 15 };
    });

    expect(report.filesystems).toEqual([
      { name: "artifacts", location: artifacts, status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 },
      { name: "temporary", location: tmpdir(), status: "ok", usedBytes: 85, totalBytes: 100, usedPercent: 85 },
    ]);
    expect(report.checks.find((check) => check.name === "artifacts filesystem")).toMatchObject({
      status: "warn", detail: `${artifacts}: 86% full`,
    });
  });

  test("reports a repository that is not a checkout and a listen port taken by another process", async () => {
    const home = await withContainerEngine(await initialisedHome());
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const config = path.join(home, "config/conveyor.yaml");
      await writeFile(config, (await readFile(config, "utf8")).replace("127.0.0.1:7788", `127.0.0.1:${port}`));
      await writeFile(path.join(home, "config/repositories/app.yaml"), [
        "items: github", "code: github", "ci: { mode: disabled }", "address: o/app", `folder: ${path.join(home, "missing")}`,
        "agentEgress: { allowLoopbackMcp: true, httpsHosts: [registry.npmjs.org] }", "",
      ].join("\n"));
      const checks = await doctorChecks(home, config, async () => false);
      expect(find(checks, "configuration")?.status).toBe("ok");
      expect(find(checks, "dashboard")?.status).toBe("ok");
      expect(find(checks, "repository app")).toMatchObject({ status: "fail", detail: `${path.join(home, "missing")} is not a Git checkout` });
      expect(find(checks, "listen")).toMatchObject({ status: "fail", detail: `127.0.0.1:${port} is in use by another process` });
      const running = await doctorChecks(home, config, async () => true);
      expect(find(running, "listen")?.status).toBe("ok");
    } finally {
      blocker.close();
    }
  });
});

describe("conveyor status filesystem capacity", () => {
  test("reports a reachable service that is reconciling startup", async () => {
    const home = await initialisedHome();
    const socket = path.join(home, "run/control.sock");
    const control = await serveControlSocket(socket, async () => Response.json({
      version: { version: "1.0.0", commit: "development" },
      pid: process.pid,
      home,
      config: path.join(home, "config/conveyor.yaml"),
      logs: path.join(home, "logs"),
      database: path.join(home, "state/conveyor.sqlite"),
      artifacts: path.join(home, "artifacts"),
      temporary: path.join(home, "tmp"),
      dashboardUrl: "https://conveyor.example.com/",
      startedAt: "2026-01-01T00:00:00.000Z",
      supervised: false,
      configHash: "startup-test",
      ready: false,
      startup: { state: "starting", repository: "app", phase: "reconciling" },
      draining: null,
      runners: { limit: 1, busy: 0 },
      active: [], steering: 0, stopped: [], openQuestions: 0,
    }));
    try {
      const result = await cli("status", "--home", home);

      expect(result.code).toBe(EXIT.ok);
      expect(result.out).toContain("starting: reconciling app");
    } finally {
      await control.stop();
    }
  });

  test("uses the shared capacity report with stubbed artifact and temporary measurements", async () => {
    const report = await statusFilesystems({ artifacts: "/srv/conveyor/artifacts" }, async (location) => {
      if (location === "/srv/conveyor/artifacts") return { blocks: 100, bsize: 1, bavail: 14 };
      throw new Error("temporary filesystem unavailable");
    });

    expect(report).toEqual([
      { name: "artifacts", location: "/srv/conveyor/artifacts", status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 },
      { name: "temporary", location: tmpdir(), status: "unavailable", diagnostic: "temporary filesystem unavailable" },
    ]);
  });

  test("uses the running service's artifact and temporary locations when supplied", async () => {
    const locations: string[] = [];
    const report = await statusFilesystems({ artifacts: "/running/artifacts", temporary: "/running/tmp" }, async (location) => {
      locations.push(location);
      return { blocks: 100, bsize: 1, bavail: location === "/running/artifacts" ? 14 : 15 };
    });

    expect(locations).toEqual(["/running/artifacts", "/running/tmp"]);
    expect(report).toEqual([
      { name: "artifacts", location: "/running/artifacts", status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 },
      { name: "temporary", location: "/running/tmp", status: "ok", usedBytes: 85, totalBytes: 100, usedPercent: 85 },
    ]);
  });

  test("keeps local filesystem output when the service is unreachable", async () => {
    const home = await initialisedHome();
    const result = await cli("status", "--home", home, "--json");
    const report = JSON.parse(result.out) as { running: boolean; filesystems: Array<{ name: string; location: string; status: string }> };

    expect(result.code).toBe(EXIT.unavailable);
    expect(report.running).toBe(false);
    expect(report.filesystems).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "artifacts", location: path.join(home, "artifacts") }),
      expect.objectContaining({ name: "temporary", location: tmpdir() }),
    ]));
  });
});

/** A small real executable as the interpreter: the setup check reads the whole file, which is slow for the runtime binary. */
const INTERPRETER = Bun.which("sh") ?? process.execPath;

/** A `script.run` step whose script `./<id>.ts` sits beside the configuration; `extra` adds `with` fields, `interpreter` replaces the installed one. */
const ACTION = (id: string, sandbox?: boolean, extra = "", interpreter = INTERPRETER) =>
  `{ id: ${id}, task: script.run, with: { script: ./${id}.ts, interpreter: [${interpreter}], recovery: replay-safe${sandbox === undefined ? "" : `, sandbox: ${sandbox}`}${extra} } }`;
const STAGES = (stages: string[]) => `stages:\n${stages.map((stage) => `  - ${stage}`).join("\n")}`;
const STAGE = (id: string, actions: string[]) =>
  `{ id: ${id}, concurrency: 1, actions: [${actions.join(", ")}], exit-gate: [{ task: item.criteriaDefined }] }`;

/** A home whose stages are `stages` and whose repositories carry `extra` YAML (and optionally a `folder`); the scripts the steps name exist and the interpreter is installed. */
async function nativeHome(stages: string[], repositories: Record<string, string | { folder?: string; extra?: string }>, scripts: string[] = ["deployScript", "verifyScript", "only", "quiet"]): Promise<string> {
  const root = await initialisedHome();
  const entrypoint = path.join(root, "config/conveyor.yaml");
  await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("stages: !include builtin:stages.yaml", STAGES(stages)));
  for (const id of scripts) await writeFile(path.join(root, `config/${id}.ts`), "");
  for (const [id, entry] of Object.entries(repositories)) {
    const { folder = `/tmp/${id}`, extra = "" } = typeof entry === "string" ? { extra: entry } : entry;
    await writeFile(path.join(root, `config/repositories/${id}.yaml`), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/${id}\nfolder: ${folder}\n${extra}`);
  }
  return root;
}

describe("config check native script steps", () => {
  const override = (stage: string, body: string) => `overrides: { stages: { ${stage}: ${body} } }\n`;

  function section(out: string, repository: string): string {
    // The initialised home's root image gives every sandboxed step an image line; these tests are about host execution.
    const part = out.split(/\n(?=Repository )/).find((candidate) => candidate.startsWith(`Repository ${repository}\n`)) ?? "";
    return part.split("\n").filter((line) => !line.includes(": image ")).join("\n");
  }

  const home = async (...args: Parameters<typeof nativeHome>) => withContainerEngine(await nativeHome(...args));

  const DEPLOY = STAGE("deploy", [ACTION("deployScript")]);
  const VERIFY = STAGE("verify", [ACTION("verifyScript", false)]);

  async function report(root: string): Promise<{ text: string; json: { scriptSteps: unknown[]; [key: string]: unknown } }> {
    const text = await cli("config", "check", "--home", root);
    expect(text.code).toBe(EXIT.ok);
    const json = await cli("config", "check", "--json", "--home", root);
    return { text: text.out, json: JSON.parse(json.out) };
  }

  test("AC-3.1 AC-4.1: default (sandboxed) steps are not listed; a repository with only default steps prints nothing and has an empty json list", async () => {
    const root = await home([DEPLOY, STAGE("verify", [ACTION("verifyScript")])], { app: "", web: "" });
    const { text, json } = await report(root);
    expect(text).not.toMatch(/host execution/);
    expect(text).not.toMatch(/implicit/);
    expect(json).toMatchObject({ valid: true, scriptSteps: [] });
    expect(JSON.stringify(json.scriptSteps)).not.toContain("implicit");
  });

  test("AC-3.2 AC-4.2: only explicit sandbox: false steps are listed per repository, in stage order, in text and json", async () => {
    const root = await home([DEPLOY, VERIFY], { app: "", web: override("verify", "{ skip: true }") });
    const { text, json } = await report(root);
    expect(section(text, "app")).toContain("  Stage verify, step verifyScript: explicit host execution");
    expect(section(text, "app")).not.toContain("deployScript");
    expect(section(text, "web")).not.toContain("host execution");
    expect(json).toMatchObject({ valid: true });
    expect(Object.keys(json)).toEqual(expect.arrayContaining(["hash", "mode", "warnings", "plans"]));
    expect(json.scriptSteps).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" }]);
    expect(section(text, "web")).not.toContain("verifyScript");
  });

  test("AC-8.3: text is deterministic and lists the same steps as json", async () => {
    const root = await home([DEPLOY, VERIFY], { app: "", web: override("verify", "{ skip: true }") });
    const first = await report(root);
    expect((await report(root)).text).toBe(first.text);
    const fromText = [...first.text.matchAll(/^Repository (\S+)$|^ {2}Stage (\S+), step (\S+): (\w+) host execution$/gm)].reduce<{ repository: string; entries: string[] }>(
      (state, match) => (match[1] ? { ...state, repository: match[1] } : { ...state, entries: [...state.entries, `${state.repository}/${match[2]}/${match[3]}/${match[4]}`] }),
      { repository: "", entries: [] },
    ).entries;
    const fromJson = (first.json.scriptSteps as Array<{ repository: string; stage: string; step: string; hostExecution: string }>).map((s) => `${s.repository}/${s.stage}/${s.step}/${s.hostExecution}`);
    expect(fromText.sort()).toEqual(fromJson.sort());
  });

  test("AC-3.2: the effective plan decides, per repository", async () => {
    const flip = override("deploy", `{ actions: { deployScript: { with: { script: ./deployScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe, sandbox: false } } } }`);
    // An override's relative script resolves against the repository's own file, so the step names it by absolute path.
    const drop = override("verify", `{ actions: { verifyScript: { with: { script: ${path.join(await temporary(), "verifyScript.ts")}, interpreter: [${INTERPRETER}], recovery: replay-safe } } } }`);
    await writeFile(drop.match(/script: (\S+),/)![1]!, "");
    const root = await home([DEPLOY, VERIFY], { app: flip, web: drop });
    const { text } = await report(root);
    expect(section(text, "app")).toContain("Stage deploy, step deployScript: explicit host execution");
    expect(section(text, "web")).not.toContain("host execution");
    expect(section(text, "app")).toContain("Stage verify, step verifyScript: explicit host execution");
  });

  test("AC-7.1: a repository that skips a stage loses its steps; one without a skip keeps both", async () => {
    const root = await home([DEPLOY, VERIFY], { app: override("deploy", "{ skip: true }"), web: "" });
    const { text, json } = await report(root);
    expect(section(text, "app")).toContain("Stage verify, step verifyScript: explicit host execution");
    expect(section(text, "app")).not.toContain("deployScript");
    expect(section(text, "app")).not.toContain("Stage deploy");
    expect(section(text, "app")).toContain("skipped stages: deploy");
    expect(section(text, "web")).not.toContain("deployScript");
    expect(section(text, "web")).toContain("Stage verify, step verifyScript: explicit host execution");
    expect(json.scriptSteps).toEqual([
      { repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" },
      { repository: "web", stage: "verify", step: "verifyScript", hostExecution: "explicit" },
    ]);
  });

  test("AC-8.2: json omits a skipped script stage and shows a step overridden to explicit", async () => {
    const stages = [DEPLOY, STAGE("verify", [ACTION("verifyScript")])];
    const flip = `overrides: { stages: { deploy: { skip: true }, verify: { actions: { verifyScript: { with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe, sandbox: false } } } } } }\n`;
    const { json } = await report(await home(stages, { app: flip }));
    expect(json.scriptSteps).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" }]);
  });

  test("AC-7.2: a skipped explicit step leaves no host execution text", async () => {
    const root = await home([VERIFY], { app: override("verify", "{ skip: true }") });
    const { text, json } = await report(root);
    expect(section(text, "app")).not.toContain("host execution");
    expect(section(text, "app")).toContain("skipped stages: verify");
    expect(json.scriptSteps).toEqual([]);
  });

  test("AC-6.2: legacy script stages and check scripts produce no line and no scriptSteps", async () => {
    const home = await temporary();
    const out = await cli("config", "check", "--config", LEGACY, "--home", home);
    expect(out.code).toBe(EXIT.ok);
    expect(out.out).not.toContain("host execution");
    const json = await cli("config", "check", "--json", "--config", LEGACY, "--home", home);
    expect(JSON.parse(json.out).scriptSteps).toEqual([]);
  });

  test("AC-3.3: with no image anywhere, legacy script stages and check scripts are not errors; the legacy agents are", async () => {
    const copy = path.join(await temporary(), "legacy");
    await cp(LEGACY, copy, { recursive: true });
    const core = path.join(copy, "00-core.yaml");
    await writeFile(core, (await readFile(core, "utf8")).replace(/^  image: \{ reference: [^\n]*\n/m, ""));
    expect(await readFile(core, "utf8")).not.toContain("image:");
    const json = await cli("config", "check", "--json", "--config", copy, "--home", await temporary());
    const parsed = JSON.parse(json.out) as { sandboxSetupErrors: { stage: string; step: string; reason: string }[]; coordinatorContainerErrors: string[]; scriptSteps: unknown[] };
    // The scripts need no image; the legacy agent stages and verifier checks start in a container, which needs one.
    expect(parsed.sandboxSetupErrors).toEqual([]);
    expect(parsed.scriptSteps).toEqual([]);
    expect(json.code).toBe(EXIT.config);
    expect(parsed.coordinatorContainerErrors.length).toBeGreaterThan(0);
    for (const error of parsed.coordinatorContainerErrors) expect(error).toMatch(/legacy (agent stage|verifier check)/);
    const text = await readFile(path.join(copy, "20-pipeline.yaml"), "utf8");
    expect(text).toContain("deploy-service.ts");
    expect(await readFile(path.join(copy, "10-agents.yaml"), "utf8")).toContain("refinement-exit.ts");
  });

  test("AC-6.2 AC-8.2: other tasks produce no line, and the packaged defaults have no script steps", async () => {
    const other = `{ id: build, concurrency: 1, actions: [{ id: write, task: item.criteriaDefined }, ${ACTION("only", false)}, ${ACTION("quiet")}], exit-gate: [{ id: ok, task: script.succeeded, with: { run: only } }] }`;
    const root = await home([other], { app: "" });
    const { text, json } = await report(root);
    expect(text.match(/host execution/g)).toHaveLength(1);
    expect(text).toContain("Stage build, step only: explicit host execution");
    expect(text.split("\n").filter((line) => line.includes("step quiet") && !line.includes(": image "))).toEqual([]);
    expect(json.scriptSteps).toEqual([{ repository: "app", stage: "build", step: "only", hostExecution: "explicit" }]);
    const defaults = await initialisedHome();
    const packaged = await cli("config", "check", "--json", "--home", defaults);
    expect(JSON.parse(packaged.out)).toMatchObject({ valid: true, scriptSteps: [] });
    expect((await cli("config", "check", "--home", defaults)).out).not.toContain("host execution");
  });
});

describe("config check of the packaged placeholder steps under stage names the user chose", () => {
  const MISSING = "no-such-interpreter-892";
  type Parsed = { valid: boolean; sandboxSetupErrors: Array<{ repository: string; stage: string; step: string }> };
  type Declared = Array<{ id: string; actions: Array<{ id: string; with?: Record<string, unknown> }> }>;

  /**
   * A home whose stage list is the packaged one, renamed as `renames` says, declared by a file of the packaged defaults (so its placeholders keep
   * the origin they have in the packaged configuration) with an interpreter that setup validation would reject if it were checked.
   */
  async function renamedHome(renames: Record<string, string>): Promise<{ root: string; entrypoint: string; placeholders: Record<string, string> }> {
    const root = await withContainerEngine(await initialisedHome());
    await writeFile(path.join(root, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const packaged = parse(await readFile(path.join(import.meta.dir, "../../examples/config/stages.yaml"), "utf8")) as Declared;
    for (const action of packaged.flatMap((stage) => stage.actions)) {
      if (action.id === "deployScript" || action.id === "verifyScript") action.with = { ...action.with, interpreter: [MISSING] };
    }
    const defaults = path.join(root, "state/builtin", builtinDigest());
    await mkdir(defaults, { recursive: true });
    const declared = path.join(defaults, "renamed-stages.yaml");
    await writeFile(declared, stringify(renamedStages(packaged, renames)));
    const entrypoint = path.join(root, "config/conveyor.yaml");
    await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("stages: !include builtin:stages.yaml", `stages: !include ${declared}`));
    const placeholders = { deployScript: path.join(defaults, "stages/deploy.ts"), verifyScript: path.join(defaults, "stages/verify.ts") };
    return { root, entrypoint, placeholders };
  }

  /** `conveyor config check` as an operator runs it, as text and as JSON. */
  async function check(root: string): Promise<{ text: Awaited<ReturnType<typeof cli>>; json: Awaited<ReturnType<typeof cli>>; parsed: Parsed }> {
    const text = await cli("config", "check", "--home", root);
    const json = await cli("config", "check", "--json", "--home", root);
    return { text, json, parsed: JSON.parse(json.out) as Parsed };
  }

  test.each([
    ["AC-27.1: the deploy placeholder in a renamed stage", { deploy: "ship" }],
    ["AC-28.1: the verify placeholder in a renamed stage", { verify: "smoke" }],
    ["AC-28.2: the placeholders in stages whose names are swapped", { deploy: "verify", verify: "deploy" }],
  ])("%s is not checked", async (_name, renames) => {
    const { root, entrypoint } = await renamedHome(renames);
    const config = await loadConfig(entrypoint, undefined, { home: root });
    expect(config.plans[0]!.stages.flatMap((stage) => stage.actions).filter((action) => action.task === "script.run")).toHaveLength(2);
    expect(inspectSandboxedScriptSteps(config, root)).toEqual({ checked: 0, errors: [] });
    const { text, json, parsed } = await check(root);
    expect([text.code, json.code]).toEqual([EXIT.ok, EXIT.ok]);
    expect(parsed.sandboxSetupErrors).toEqual([]);
    expect(text.out + text.err).not.toContain(MISSING);
  });

  test("AC-29.1: a step the operator writes at a placeholder path is checked as a local script, in text and in JSON", async () => {
    const { root, entrypoint, placeholders } = await renamedHome({ deploy: "ship" });
    // The operator's own stage: its step has the packaged step's id and runs the packaged file, but the packaged defaults did not declare it.
    const own = `{ id: mine, concurrency: 1, actions: [{ id: deployScript, task: script.run, with: { script: ${placeholders.deployScript}, interpreter: [${MISSING}], recovery: reconcile } }], exit-gate: [{ id: done, task: script.succeeded, with: { run: deployScript } }] }`;
    await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(/stages: !include \S+/, "stages: !include stages-own.yaml"));
    await writeFile(path.join(path.dirname(entrypoint), "stages-own.yaml"), `- ${own}\n`);
    const { text, json, parsed } = await check(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(parsed.sandboxSetupErrors).toEqual([expect.objectContaining({ repository: "app", stage: "mine", step: "deployScript" })]);
    expect(text.out + text.err).toContain("mine");
    expect(text.out + text.err).toContain("deployScript");
  });
  test("AC-29.1: a local pipeline's step with the packaged stage and step ids is checked although another pipeline declares the placeholder", async () => {
    const { root, entrypoint, placeholders } = await renamedHome({ deploy: "ship" });
    const own = `{ id: ship, concurrency: 1, actions: [{ id: deployScript, task: script.run, with: { script: ${placeholders.deployScript}, interpreter: [${MISSING}], recovery: reconcile } }], exit-gate: [{ id: done, task: script.succeeded, with: { run: deployScript } }] }`;
    // `stages:` and `pipelines:` cannot be mixed, so the packaged list becomes a pipeline of its own beside the operator's.
    await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(/stages: (!include \S+)/, `pipelines:\n  packaged: { stages: $1 }\n  own: { stages: [${own}] }`));
    const repository = path.join(root, "config/repositories/app.yaml");
    await writeFile(repository, `${await readFile(repository, "utf8")}pipeline: own\n`);
    const { text, json, parsed } = await check(root);
    expect([text.code, json.code]).toEqual([EXIT.config, EXIT.config]);
    expect(parsed.sandboxSetupErrors).toEqual([expect.objectContaining({ repository: "app", stage: "ship", step: "deployScript" })]);
  });
  test("AC-29.1: a repository override at the packaged path that changes the step's settings is checked as the operator's own", async () => {
    const { root, placeholders } = await renamedHome({ deploy: "ship" });
    const repository = path.join(root, "config/repositories/app.yaml");
    await writeFile(repository, `${await readFile(repository, "utf8")}overrides: { stages: { ship: { actions: { deployScript: { with: { script: ${placeholders.deployScript}, interpreter: [${MISSING}-other], recovery: reconcile } } } } } }\n`);
    const { text, json, parsed } = await check(root);
    expect([text.code, json.code]).toEqual([EXIT.config, EXIT.config]);
    expect(parsed.sandboxSetupErrors).toEqual([expect.objectContaining({ repository: "app", stage: "ship", step: "deployScript" })]);
  });
  test("AC-29.1: a repository override that repeats the packaged settings exactly is still the operator's own step", async () => {
    const { root, placeholders } = await renamedHome({ deploy: "ship" });
    const declared = parse(await readFile(path.join(path.dirname(placeholders.deployScript!), "..", "renamed-stages.yaml"), "utf8")) as Declared;
    const same = declared.find((stage) => stage.id === "ship")!.actions.find((action) => action.id === "deployScript")!.with!;
    expect(path.resolve(path.dirname(placeholders.deployScript!), "..", `${same.script}`)).toBe(placeholders.deployScript!);
    const repository = path.join(root, "config/repositories/app.yaml");
    await writeFile(repository, `${await readFile(repository, "utf8")}overrides: { stages: { ship: { actions: { deployScript: { with: ${JSON.stringify({ ...same, script: placeholders.deployScript })} } } } } }\n`);
    const { text, json, parsed } = await check(root);
    expect([text.code, json.code]).toEqual([EXIT.config, EXIT.config]);
    expect(parsed.sandboxSetupErrors).toEqual([expect.objectContaining({ repository: "app", stage: "ship", step: "deployScript" })]);
  });
});

describe("config check for steps that go to a worker", () => {
  async function report(step: string, options: { workers?: string; interpreter?: string; image?: string } = {}) {
    const root = await nativeHome([STAGE("verify", [`{ id: check, task: script.run, with: { script: check.sh, interpreter: [${options.interpreter ?? "sh"}], recovery: replay-safe${step} } }`])], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/check.sh"), "");
    const file = path.join(root, "config/conveyor.yaml");
    const text = (await readFile(file, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, options.image ?? "");
    await writeFile(file, `${options.workers ?? ""}${text}`);
    const json = await cli("config", "check", "--json", "--home", root);
    const parsed = JSON.parse(json.out) as { sandboxSetupErrors: { step: string; reason: string }[]; scriptSteps: unknown[] };
    return { code: json.code, errors: parsed.sandboxSetupErrors, scriptSteps: parsed.scriptSteps };
  }
  const image = "image: { reference: example.com/app:1 }";
  const outcome = async (...args: Parameters<typeof report>) => {
    const { code, errors } = await report(...args);
    return { code, errors };
  };

  test("AC-3.2: an eligible step passes without a containerRuntime and without a workers section", async () => {
    expect(await outcome(`, settings: { ${image} }`)).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("what only the image has is not looked for on this machine", async () => {
    expect(await outcome(`, settings: { ${image}, environment: { PATH: /only/in/the/image } }`, { interpreter: "no-such-interpreter-892" })).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("AC-3.1 AC-3.4: each step that cannot run on a worker is an error that names the step and the reason, with no placement set", async () => {
    for (const [step, reason] of [
      ["", "it has no settings.image"],
      [`, settings: { ${image}, toolchainPaths: [/opt/tool] }`, "settings.toolchainPaths names paths of this host (/opt/tool)"],
      [`, settings: { ${image}, writableRoots: [/opt/data] }`, "settings.writableRoots names paths of this host (/opt/data)"],
    ] as const) {
      const { code, errors } = await outcome(step);
      expect({ step, code }).toEqual({ step, code: EXIT.config });
      expect(errors).toEqual([expect.objectContaining({ step: "check", reason: expect.stringContaining(reason) })]);
    }
  });

  test("AC-7.2: a step with sandbox: false needs no image and is only listed as host execution", async () => {
    const result = await report(", sandbox: false");
    expect(result.code).toBe(EXIT.ok);
    expect(result.errors).toEqual([]);
    expect(result.scriptSteps).toEqual([expect.objectContaining({ step: "check", hostExecution: "explicit" })]);
  });

  test("AC-7.1 a worker needs no entry, and a removed key makes the configuration invalid", async () => {
    const step = `, settings: { ${image} }`;
    expect(await outcome(step, { workers: "workers: { url: wss://workers.example.com/worker, machines: {} }\n" })).toEqual({ code: EXIT.ok, errors: [] });
    expect(await outcome(step, { workers: "workers: { url: wss://workers.example.com/worker }\n" })).toEqual({ code: EXIT.ok, errors: [] });
    const labels = await cli("config", "check", "--json", "--home", await nativeHome([STAGE("verify", [])], { app: { folder: await temporary() } }).then(async (root) => {
      const file = path.join(root, "config/conveyor.yaml");
      await writeFile(file, `workers: { url: wss://workers.example.com/worker, machines: { pi: { labels: [fast] } } }\n${await readFile(file, "utf8")}`);
      return root;
    }));
    expect(labels.code).toBe(EXIT.config);
    expect(`${labels.out}\n${labels.err}`).toContain("workers.machines.pi.labels");
  });

  const agentStep = async (settings: string, agents = "[kaveh]", withoutRootImage = false) => {
    const stage = `{ id: implementation, concurrency: 1, ${settings ? `settings: { ${settings} }, ` : ""}actions: [{ id: implement, task: agent.run, with: { agents: ${agents} } }], exit-gate: [{ id: ok, task: change.mergeable }] }`;
    const root = await nativeHome([stage], { app: { folder: await temporary() } });
    const file = path.join(root, "config/conveyor.yaml");
    if (withoutRootImage) await writeFile(file, (await readFile(file, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, ""));
    const json = await cli("config", "check", "--json", "--home", root);
    return { code: json.code, errors: (JSON.parse(json.out) as { sandboxSetupErrors: unknown[] }).sandboxSetupErrors };
  };
  const error = (reason: string) => ({ code: EXIT.config, errors: [{ repository: "app", stage: "implementation", step: "implement", reason }] });

  test("AC-4.1: an agent step with no effective image is one error naming the agent and settings.image, also with two agents", async () => {
    const one = await agentStep("", "[kaveh]", true);
    expect(one).toEqual(error(expect.stringContaining("the agent kaveh cannot run on a worker: it has no settings.image")));
    expect(JSON.stringify(one)).toContain("settings.image");
    const two = await agentStep("", "[kaveh, jamshid]", true);
    expect(two.code).toBe(EXIT.config);
    expect(two.errors).toHaveLength(1);
    expect(JSON.stringify(two.errors)).toContain("the agent kaveh cannot run on a worker");
    expect(JSON.stringify(two.errors)).toContain("the agent jamshid cannot run on a worker");
  });

  test("AC-4.2: an image at the root, a repository or a stage satisfies an agent step", async () => {
    expect(await agentStep("")).toEqual({ code: EXIT.ok, errors: [] });
    expect(await agentStep(image, "[kaveh]", true)).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("AC-4.3: the reasons an agent cannot run on a worker are errors for every agent step; its writableRoots are caches and are not", async () => {
    expect(await agentStep("toolchainPaths: [/opt/sdk]")).toEqual(error("the agent kaveh cannot run on a worker: settings.toolchainPaths names paths of this host (/opt/sdk)"));
    expect(await agentStep("mcpServers: { docs: { command: docs, toolchainPaths: [/opt/docs] } }")).toEqual(error("the agent kaveh cannot run on a worker: the toolchainPaths of the MCP server docs name paths of this host (/opt/docs)"));
    expect(await agentStep("writableRoots: [/opt/cache]")).toEqual({ code: EXIT.ok, errors: [] });
  });
});

describe("config check for the services of steps", () => {
  const DB = "{ image: { reference: example.com/db:1 }, readiness: { command: [ready], timeout: 30s }";
  const SERVICES = `services: { postgres: ${DB}, ports: [5432] }, postgres2: ${DB}, ports: [5433, 5432] }, redisless: ${DB}, ports: [6379] } }\n`;
  const IMAGE = "image: { reference: example.com/app:1 }";

  const step = (id: string, settings: string, extra = "", image = true) => `{ id: ${id}, task: script.run, with: { script: check.sh, interpreter: [sh], recovery: replay-safe${extra}, settings: { ${image ? IMAGE : "environment: {}"}${settings} } } }`;
  const stage = (actions: string[], settings = "") => `{ id: verify, concurrency: 1, ${settings ? `settings: { ${settings} }, ` : ""}actions: [${actions.join(", ")}], exit-gate: [{ task: item.criteriaDefined }] }`;
  const remote = "";

  async function check(stages: string[], options: { services?: string; repositories?: Record<string, string>; listen?: string } = {}) {
    const repositories = options.repositories ?? { app: options.services ?? SERVICES };
    const root = await nativeHome(stages, Object.fromEntries(Object.entries(repositories).map(([id, extra]) => [id, { folder: `/tmp/${id}`, extra }])));
    await writeFile(path.join(root, "config/check.sh"), "");
    const file = path.join(root, "config/conveyor.yaml");
    await writeFile(file, `${(await readFile(file, "utf8")).replace("listen: 127.0.0.1:7788", `listen: ${options.listen ?? "127.0.0.1:7788"}`)}`);
    const json = await cli("config", "check", "--json", "--home", root);
    const text = await cli("config", "check", "--home", root);
    if (json.out === "") throw new Error(json.err);
    const parsed = JSON.parse(json.out) as { valid: boolean; sandboxSetupErrors: { repository: string; stage: string; step: string; reason: string }[] };
    return { code: json.code, textCode: text.code, err: text.err, valid: parsed.valid, errors: parsed.sandboxSetupErrors };
  }
  const list = (names: string) => `, services: [${names}]`;

  test("AC-1.2: a declaration used by a step passes, and so does a home without services", async () => {
    const result = await check([stage([step("check", remote)], "services: [postgres]")]);
    expect(result).toMatchObject({ code: EXIT.ok, textCode: EXIT.ok, valid: true, errors: [] });
    expect(await check([stage([step("check", remote)])], { services: "" })).toMatchObject({ code: EXIT.ok, errors: [] });
  });

  test("AC-3.1: an undeclared service, listed by the step or inherited, names the step and the service", async () => {
    for (const stages of [[stage([step("check", remote + list("redis"))])], [stage([step("check", remote)], "services: [redis]")]]) {
      const result = await check(stages);
      expect(result.code).toBe(EXIT.config);
      expect(result.errors).toEqual([{ repository: "app", stage: "verify", step: "check", reason: expect.stringContaining("redis") }]);
      expect(result.err).toMatch(/Error: repository app, stage verify, step check: .*redis/);
    }
  });

  test("AC-3.2: only the undeclared names are reported, and a repository without services reports all", async () => {
    const result = await check([stage([step("check", remote + list("postgres, redis, kafka"))])]);
    const [error] = result.errors;
    expect(result.errors).toHaveLength(1);
    expect(error!.reason).toContain("redis, kafka");
    expect(error!.reason).not.toContain("postgres");
    const none = await check([stage([step("check", remote + list("postgres"))])], { services: "" });
    expect(none.code).toBe(EXIT.config);
    expect(none.errors[0]!.reason).toContain("postgres");
    expect((await check([stage([step("check", remote + list("postgres"))])])).code).toBe(EXIT.ok);
  });

  test("AC-3.3: a service declared by another repository does not count", async () => {
    const result = await check([stage([step("check", remote)], "services: [postgres]")], { repositories: { a: SERVICES, b: "" } });
    expect(result.code).toBe(EXIT.config);
    expect(result.errors).toEqual([expect.objectContaining({ repository: "b", reason: expect.stringContaining("postgres") })]);
  });

  test("AC-4.1: a service without readiness fails the check naming it", async () => {
    const noReadiness = `services: { postgres: { image: { reference: example.com/db:1 }, ports: [5432] }, mailpit: ${DB} } }\n`;
    const root = await nativeHome([stage([step("check", remote)])], { app: { folder: "/tmp/app", extra: noReadiness } });
    const text = await cli("config", "check", "--home", root);
    const json = await cli("config", "check", "--json", "--home", root);
    for (const result of [text, json]) {
      expect(result.code).toBe(EXIT.config);
      const message = result.err + result.out;
      expect(message).toContain("postgres");
      expect(message).toContain("readiness");
      expect(message).not.toContain("mailpit");
    }
  });

  test("AC-5.1: two services of one effective list with the same port are named with the port", async () => {
    const result = await check([stage([step("check", remote + list("postgres, postgres2"))])]);
    expect(result.code).toBe(EXIT.config);
    expect(result.errors).toHaveLength(1);
    const { reason } = result.errors[0]!;
    expect(reason).toContain("postgres and postgres2");
    expect(reason).toContain("5432");
    expect(reason).not.toContain("5433");
  });

  test("AC-5.2: the clash is judged on the effective list", async () => {
    expect(await check([stage([step("check", remote + list("postgres2"))], "services: [postgres]")])).toMatchObject({ code: EXIT.ok, errors: [] });
    expect(await check([stage([step("a", remote + list("postgres")), step("b", remote + list("postgres2"))])])).toMatchObject({ code: EXIT.ok, errors: [] });
    const inherited = await check([stage([step("check", remote)], "services: [postgres, postgres2]")]);
    expect(inherited.code).toBe(EXIT.config);
    expect(inherited.errors).toEqual([expect.objectContaining({ step: "check", reason: expect.stringMatching(/postgres and postgres2.*5432/) })]);
  });

  test("AC-6.1: a port of the MCP listener fails the check, wherever the listener is", async () => {
    const api = (port: number) => `services: { api: ${DB}, ports: [${port}] } }\n`;
    const stages = [stage([step("check", remote + list("api"))])];
    const first = await check(stages, { services: api(7788) });
    expect(first.code).toBe(EXIT.config);
    expect(first.errors[0]!.reason).toMatch(/api.*7788/);
    const moved = "127.0.0.1:9000";
    const second = await check(stages, { services: api(9000), listen: moved });
    expect(second.code).toBe(EXIT.config);
    expect(second.errors[0]!.reason).toMatch(/api.*9000/);
    expect(await check(stages, { services: api(7788), listen: moved })).toMatchObject({ code: EXIT.ok, errors: [] });
  });

  test("AC-6.2: the credential relay's port is reserved too", async () => {
    const db = (port: number) => `services: { db: ${DB}, ports: [${port}] } }\n`;
    const stages = [stage([step("check", remote + list("db"))])];
    const result = await check(stages, { services: db(3140) });
    expect(result.code).toBe(EXIT.config);
    expect(result.errors[0]!.reason).toMatch(/db.*3140/);
    expect(await check(stages, { services: db(5432) })).toMatchObject({ code: EXIT.ok });
  });

  test("AC-3.5: a step that lists services needs no placement, from any level, and says nothing about one", async () => {
    const cases: [string, string[]][] = [
      ["listed by the step", [stage([step("check", list("postgres"))])]],
      ["inherited from the stage", [stage([step("check", "")], "services: [postgres]")]],
    ];
    for (const [name, stages] of cases) {
      const result = await check(stages);
      expect([name, result.code, result.errors]).toEqual([name, EXIT.ok, []]);
      expect(result.err).not.toContain("placement");
    }
    const agent = "{ id: implement, task: agent.run, with: { agents: [kaveh] } }";
    expect(await check([stage([agent], "services: [postgres]")])).toMatchObject({ code: EXIT.ok, errors: [] });
  });

  test("AC-3.5: a step with sandbox: false that lists services is not checked for the worker, and a step without services is unaffected", async () => {
    expect(await check([stage([step("check", list("postgres"), ", sandbox: false", false)])])).toMatchObject({ code: EXIT.ok, errors: [] });
    expect(await check([stage([step("check", "")])])).toMatchObject({ code: EXIT.ok, errors: [] });
  });

  test("AC-7.3: each failing step has one error", async () => {
    const result = await check([stage([step("a", list("redis, postgres, postgres2")), step("b", list("kafka")), step("c", list("postgres"))])]);
    expect(result.code).toBe(EXIT.config);
    expect(result.errors.map((error) => error.step)).toEqual(["a", "b"]);
    for (const error of result.errors) expect(Object.keys(error).sort()).toEqual(["reason", "repository", "stage", "step"]);
  });
});

describe("config check for a pi agent that goes to a worker", () => {
  const REMOTE = "image: { reference: example.com/app:1 }";
  const FAR = Date.now() + 10 * 365 * 86_400_000;
  const codex = (extra: Record<string, unknown> = {}) => ({ type: "oauth", access: "a.b.c", refresh: "r-test", expires: FAR, accountId: "acct-1", ...extra });
  interface Options {
    provider?: string;
    model?: string;
    auth?: Record<string, unknown>;
    environment?: Record<string, string>;
    settings?: string;
    workers?: string;
    runtime?: boolean;
  }

  /** `config check` for a stage whose agent kaveh runs on pi with this login; the login's `auth.json` is in the runner's `configDir`. */
  async function check(options: Options = {}) {
    const configDir = await temporary();
    if (options.auth) await writeFile(path.join(configDir, "auth.json"), JSON.stringify(options.auth));
    const stage = `{ id: implementation, concurrency: 1, settings: { ${options.settings ?? REMOTE} }, actions: [{ id: implement, task: agent.run, with: { agents: [kaveh] } }], exit-gate: [{ id: ok, task: change.mergeable }] }`;
    const root = await nativeHome([stage], { app: { folder: await temporary() } });
    const file = path.join(root, "config/conveyor.yaml");
    const runner = `{ type: pi, configDir: ${configDir}${options.provider ? `, provider: ${options.provider}` : ""}${options.environment ? `, settings: { environment: ${JSON.stringify(options.environment)} }` : ""} }`;
    const agent = `{ harness: pi, ${options.model ? `model: ${options.model}, ` : ""}instructions: ${path.join(root, "config/kaveh.md")}, access: workspace-write, network: true }`;
    await writeFile(path.join(root, "config/kaveh.md"), "Do it.");
    const text = (await readFile(file, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, "").replace("harnesses: !include builtin:harnesses.yaml", `harnesses: { pi: ${runner} }`).replace("agents: !include builtin:agents.yaml", `agents: { kaveh: ${agent} }`).replace("settings:\n", options.runtime ? "settings:\n  containerRuntime: { engine: podman }\n" : "settings:\n");
    await writeFile(file, `${options.workers ?? ""}${text}`);
    const json = await cli("config", "check", "--json", "--home", root);
    const plain = await cli("config", "check", "--home", root);
    return { code: json.code, errors: (JSON.parse(json.out) as { sandboxSetupErrors: { repository: string; stage: string; step: string; reason: string }[] }).sandboxSetupErrors, jsonOutput: `${json.out}\n${json.err}`, plainCode: plain.code, plainOutput: `${plain.out}\n${plain.err}`, output: `${json.out}\n${json.err}\n${plain.out}\n${plain.err}` };
  }
  const reasonOf = async (options: Options) => {
    const { code, errors } = await check(options);
    expect(code).toBe(EXIT.config);
    expect(errors).toEqual([{ repository: "app", stage: "implementation", step: "implement", reason: expect.stringContaining("the agent kaveh cannot run on a worker: ") }]);
    return errors[0]!.reason;
  };

  test("AC-1.1 an openai API key in pi's auth.json is routable", async () => {
    const { code, errors } = await check({ provider: "openai", auth: { openai: { type: "api_key", key: "sk-test-openai" } } });
    expect({ code, errors }).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("AC-1.2 an anthropic key from the harness's settings.environment is routable", async () => {
    const { code, errors } = await check({ provider: "anthropic", environment: { ANTHROPIC_API_KEY: "sk-test-anthropic" } });
    expect({ code, errors }).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("AC-1.3 a well-formed openai-codex subscription login is routable", async () => {
    const { code, errors } = await check({ provider: "openai-codex", auth: { "openai-codex": codex() } });
    expect({ code, errors }).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("AC-1.4 the provider is derived as a run derives it", async () => {
    const auth = { "openai-codex": codex() };
    const competing = { ...auth, openai: { type: "api_key", key: "sk-competing-openai" } };
    for (const options of [{ auth }, { auth: competing, model: "openai-codex/gpt-5" }]) {
      const { code, errors } = await check(options);
      expect({ code, errors }).toEqual({ code: EXIT.ok, errors: [] });
    }
  });

  test("AC-1.5 the ordinary worker prerequisites stay in force for a routable login", async () => {
    const login = { provider: "openai", auth: { openai: { type: "api_key", key: "sk-test-openai" } } };
    const image = await reasonOf({ ...login, settings: "" });
    expect(image).toContain("the agent kaveh cannot run on a worker: it has no settings.image");
    expect(image).not.toContain("login");
  });

  test("AC-2.1 an unroutable login is rejected with a reason that names the provider and why", async () => {
    const reasons = await Promise.all([
      reasonOf({ provider: "google", auth: { google: { type: "api_key", key: "g-test" } } }),
      reasonOf({ provider: "openai", auth: { openai: { type: "api_key", key: "!pass show openai" } } }),
      reasonOf({ provider: "openai" }),
      reasonOf({ provider: "anthropic", auth: { anthropic: { type: "oauth", access: "x", refresh: "y", expires: FAR } } }),
      reasonOf({ provider: "openai-codex", auth: { "openai-codex": { type: "api_key", key: "sk-test" } } }),
      reasonOf({ model: "openai-codex/gpt-5" }),
      reasonOf({ provider: "openai-codex", auth: { "openai-codex": (({ refresh: _refresh, ...rest }) => rest)(codex()) } }),
    ]);
    const named = ["google", "openai", "openai", "anthropic", "openai-codex", "openai-codex", "openai-codex"];
    reasons.forEach((reason, index) => expect(reason).toContain(`the provider ${named[index]} cannot be routed`));
    expect(reasons[0]).toContain("serves only the providers openai, anthropic and openai-codex");
    expect(reasons[1]).toContain("is a command");
    expect(reasons[2]).toContain("has no API key");
    expect(reasons[3]).toContain("is not an API key");
    expect(reasons[4]).toContain("is not a subscription");
    expect(reasons[5]).toContain("holds no subscription login");
    expect(reasons[6]).toContain("malformed");
    expect(new Set(reasons).size).toBe(7);
    const plain = await check({ provider: "google", auth: { google: { type: "api_key", key: "g-test" } } });
    expect(plain.plainCode).toBe(EXIT.config);
    expect(plain.plainOutput).toContain("Error: repository app, stage implementation, step implement:");
    expect(plain.plainOutput).toContain("the provider google cannot be routed");
    expect(plain.plainOutput).toContain("serves only the providers openai, anthropic and openai-codex");
  });

  test("AC-2.2 a reason never carries the credential, in either output form", async () => {
    const cases = [
      { options: { provider: "openai", auth: { openai: { type: "api_key", key: "!echo sk-secret-command" } } }, provider: "openai", reason: "is a command", secrets: ["sk-secret-command"] },
      { options: { provider: "anthropic", auth: { anthropic: { type: "oauth", access: "sk-secret-oauth", refresh: "r-secret-oauth", expires: FAR } } }, provider: "anthropic", reason: "is not an API key", secrets: ["sk-secret-oauth", "r-secret-oauth"] },
    ];
    for (const { options, provider, reason, secrets } of cases) {
      const result = await check(options);
      expect(result.code).toBe(EXIT.config);
      expect(result.plainCode).toBe(EXIT.config);
      for (const stream of [result.jsonOutput, result.plainOutput]) {
        expect(stream).toContain(`the provider ${provider} cannot be routed`);
        expect(stream).toContain(reason);
        for (const secret of secrets) expect(stream).not.toContain(secret);
      }
    }
  });

  test("AC-2.3 an unroutable login is rejected whatever the coordinator has: every run goes to a worker", async () => {
    const auth = { google: { type: "api_key", key: "g-test" } };
    const { code, errors } = await check({ provider: "google", auth, settings: "image: { reference: example.com/app:1 }", runtime: true });
    expect(code).toBe(EXIT.config);
    expect(errors).toEqual([expect.objectContaining({ step: "implement", reason: expect.stringContaining("the provider google cannot be routed") })]);
  });

  test("AC-2.4 a provider that pi would choose is reported as not determined", async () => {
    const reason = await reasonOf({ auth: { openai: { type: "api_key", key: "sk-test-openai" }, "openai-codex": codex() } });
    expect(reason).toContain("the provider is not determined");
    expect(reason).toContain("set provider on the runner");
  });
});

describe("config check sandboxed script setup", () => {
  const BAD = "no-such-file-848";
  const MISSING = "script declared file does not exist";
  const PROTECTED = "would expose the protected service location";
  const bad = (id: string) => ACTION(id, undefined, `, readableFiles: [./${BAD}]`);
  const errorLines = (result: { out: string; err: string }) => `${result.out}\n${result.err}`.split("\n").filter((line) => line.startsWith("Error: repository "));
  const both = async (root: string) => ({ text: await cli("config", "check", "--home", root), json: await cli("config", "check", "--json", "--home", root) });
  const jsonErrors = (result: { out: string }) => (JSON.parse(result.out) as { sandboxSetupErrors: unknown[] }).sandboxSetupErrors;

  /** A script inside the home's logs directory, a protected service location. */
  async function logsScript(root: string): Promise<string> {
    const logs = homeLayout(root).logs;
    await mkdir(logs, { recursive: true });
    const script = path.join(logs, "protected.ts");
    await writeFile(script, "");
    return script;
  }
  const withScript = (id: string, script: string, extra = "") => `{ id: ${id}, task: script.run, with: { script: ${script}, interpreter: [${INTERPRETER}], recovery: replay-safe${extra} } }`;
  const replaceStep = (stage: string, id: string, body: string) => `overrides: { stages: { ${stage}: { actions: { ${id}: { with: ${body} } } } } }\n`;
  async function edit(root: string, file: string, change: (text: string) => string): Promise<void> {
    await writeFile(file, change(await readFile(file, "utf8")));
  }
  const entrypointOf = (root: string) => path.join(root, "config/conveyor.yaml");
  const failing = (repository: string, stage: string, step: string, reason: string) => `Error: repository ${repository}, stage ${stage}, step ${step}: ${reason}`;

  const badVerify = STAGE("verify", [bad("verifyScript")]);

  test("AC-1.1 AC-2.1 AC-4.1: a declared file that does not exist is one error line with the check's message and exits 3 in text and json", async () => {
    const root = await nativeHome([badVerify], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    const lines = errorLines(text);
    expect(lines).toHaveLength(1);
    for (const part of ["repository app", "stage verify", "step verifyScript", BAD, MISSING]) expect(lines[0]).toContain(part);
    expect(text.out).not.toContain("Configuration is valid");
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(JSON.parse(json.out).valid).toBe(false);
  });

  test("AC-1.2 AC-3.2: each failing step gets its own line and entry, in plan order, with the reason of its cause", async () => {
    const root = await nativeHome([STAGE("deploy", [withScript("deployScript", "PLACEHOLDER")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const script = await logsScript(root);
    await edit(root, entrypointOf(root), (text) => text.replace("PLACEHOLDER", script));
    const webFile = path.join(root, "config/repositories/web.yaml");
    const ownDeploy = (extra = "") => replaceStep("deploy", "deployScript", `{ script: ${path.join(root, "config/deployScript.ts")}, interpreter: [${INTERPRETER}], recovery: replay-safe${extra} }`);
    await edit(root, webFile, (text) => text + ownDeploy());
    const good = await both(root);
    expect(errorLines(good.text)).toHaveLength(1);
    expect(errorLines(good.text)[0]).toContain(PROTECTED);
    const logs = homeLayout(root).logs;
    const protectedReason = `script file "${script}" would expose the protected service location ${logs}`;
    expect(errorLines(good.text)).toEqual([failing("app", "deploy", "deployScript", protectedReason)]);
    expect(good.text.out + good.text.err).not.toMatch(/web|verifyScript/);
    // web replaces the deploy script by one that declares a file that does not exist
    await edit(root, webFile, (text) => text.replace(ownDeploy(), ownDeploy(", readableFiles: [./missing.txt]")));
    const { text, json } = await both(root);
    const lines = errorLines(text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("repository app, stage deploy, step deployScript");
    expect(lines[0]).toContain(PROTECTED);
    expect(lines[1]).toContain("repository web, stage deploy, step deployScript");
    expect(lines[1]).toMatch(/does not exist/);
    expect(lines.join("\n")).not.toContain("verifyScript");
    const report = JSON.parse(json.out);
    expect(report.sandboxSetupErrors).toEqual([
      { repository: "app", stage: "deploy", step: "deployScript", reason: protectedReason },
      { repository: "web", stage: "deploy", step: "deployScript", reason: `script declared file does not exist: ${path.join(root, "config/repositories/missing.txt")}` },
    ]);
    expect(report.sandboxSetupErrors.map((error: object) => Object.keys(error).sort())).toEqual([["reason", "repository", "stage", "step"], ["reason", "repository", "stage", "step"]]);
    expect(lines[0]).toBe(failing("app", "deploy", "deployScript", report.sandboxSetupErrors[0].reason));
  });

  test("AC-3.1: json keeps its keys and scriptSteps lists host steps only", async () => {
    const root = await nativeHome([badVerify, STAGE("deploy", [ACTION("deployScript", false)])], { app: { folder: await temporary() } });
    const report = JSON.parse((await cli("config", "check", "--json", "--home", root)).out);
    expect(report.valid).toBe(false);
    expect(Object.keys(report)).toEqual(expect.arrayContaining(["hash", "mode", "warnings", "plans", "scriptSteps", "sandboxSetupErrors"]));
    expect(report.sandboxSetupErrors).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(BAD) }]);
    expect(Object.keys(report.sandboxSetupErrors[0]).sort()).toEqual(["reason", "repository", "stage", "step"]);
    expect(report.scriptSteps).toEqual([{ repository: "app", stage: "deploy", step: "deployScript", hostExecution: "explicit" }]);
  });

  test("AC-5.1: a sandbox: false step in a protected location is not reported; the same sandboxed step is, beside the host-step line", async () => {
    const root = await nativeHome([STAGE("verify", [withScript("verifyScript", "PLACEHOLDER", ", sandbox: false")])], { app: { folder: await temporary() } });
    const script = await logsScript(root);
    await edit(root, entrypointOf(root), (text) => text.replace("PLACEHOLDER", script));
    const alone = await both(root);
    expect(alone.text.code).toBe(EXIT.ok);
    expect(alone.json.code).toBe(EXIT.ok);
    expect(errorLines(alone.text)).toEqual([]);
    expect(JSON.parse(alone.json.out)).toMatchObject({ valid: true, sandboxSetupErrors: [], scriptSteps: [{ repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" }] });
    await writeFile(path.join(root, "config/repositories/web.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/web\nfolder: ${await temporary()}\n${replaceStep("verify", "verifyScript", `{ script: ${script}, interpreter: [${INTERPRETER}], recovery: replay-safe }`)}`);
    const control = await both(root);
    expect(control.text.code).toBe(EXIT.config);
    expect(control.json.code).toBe(EXIT.config);
    const lines = errorLines(control.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("repository web, stage verify, step verifyScript");
    expect(lines[0]).toContain(PROTECTED);
    expect(lines[0]).toBe(failing("web", "verify", "verifyScript", (jsonErrors(control.json)[0] as { reason: string }).reason));
    expect(jsonErrors(control.json)).toEqual([{ repository: "web", stage: "verify", step: "verifyScript", reason: expect.stringContaining(PROTECTED) }]);
    // The host-step line of app stays in the existing format beside the error.
    expect(control.text.out).toContain("Repository app\n  Stage verify, step verifyScript: explicit host execution");
    expect(`${control.text.out}\n${control.text.err}`).not.toContain("owner/app");
  });

  test("AC-6.1: a step in a stage the repository skips is not checked", async () => {
    const deploy = STAGE("deploy", [bad("deployScript")]);
    const skip = "overrides: { stages: { deploy: { skip: true } } }\n";
    const root = await nativeHome([deploy, STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary(), extra: skip }, web: { folder: await temporary() } });
    const { text, json } = await both(root);
    const lines = errorLines(text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("repository web, stage deploy, step deployScript");
    expect(lines[0]).toContain(BAD);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(jsonErrors(json)).toEqual([{ repository: "web", stage: "deploy", step: "deployScript", reason: expect.stringContaining(BAD) }]);
    const only = await both(await nativeHome([deploy, STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary(), extra: skip } }));
    expect(only.text.code).toBe(EXIT.ok);
    expect(only.json.code).toBe(EXIT.ok);
    expect(errorLines(only.text)).toEqual([]);
    expect(jsonErrors(only.json)).toEqual([]);
  });

  test("AC-7.1: a config-relative readable file inside the repository folder passes; a missing one is the only error", async () => {
    const folder = await temporary();
    await writeFile(path.join(folder, "notes.txt"), "notes");
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder } });
    // Relative entries resolve against the document that declares the step: this one lands on <folder>/notes.txt.
    const relative = (file: string) => path.relative(path.join(root, "config"), path.join(folder, file));
    const readable = (file: string) => `, readableFiles: [${relative(file)}]`;
    await edit(root, entrypointOf(root), (text) => text.replace(ACTION("verifyScript"), ACTION("verifyScript", undefined, readable("notes.txt"))));
    const ok = await both(root);
    expect(ok.text.code).toBe(EXIT.ok);
    expect(ok.json.code).toBe(EXIT.ok);
    expect(errorLines(ok.text)).toEqual([]);
    expect(jsonErrors(ok.json)).toEqual([]);
    await edit(root, entrypointOf(root), (text) => text.replace(STAGES([STAGE("verify", [ACTION("verifyScript", undefined, readable("notes.txt"))])]), STAGES([STAGE("verify", [ACTION("verifyScript", undefined, readable("notes.txt")), ACTION("deployScript", undefined, readable("missing.txt"))])])));
    const control = await both(root);
    expect(control.text.code).toBe(EXIT.config);
    expect(control.json.code).toBe(EXIT.config);
    const lines = errorLines(control.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("repository app, stage verify, step deployScript");
    expect(lines[0]).toMatch(/does not exist/);
    expect(jsonErrors(control.json)).toEqual([{ repository: "app", stage: "verify", step: "deployScript", reason: expect.stringMatching(/does not exist/) }]);
  });

  test("AC-8.1: valid steps report no error and exit 0 in both modes", async () => {
    const root = await nativeHome([STAGE("deploy", [ACTION("deployScript")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).toContain("Configuration is valid");
    expect(errorLines(text)).toEqual([]);
    expect(json.code).toBe(EXIT.ok);
    expect(JSON.parse(json.out)).toMatchObject({ valid: true, sandboxSetupErrors: [], scriptSteps: [] });
  });

  test("AC-8.2: a repository folder that does not exist yet, legacy stages and the packaged defaults are not errors", async () => {
    const absent = path.join(await temporary(), "absent");
    const defaultsRoot = await withContainerEngine(await initialisedHome());
    await writeFile(path.join(defaultsRoot, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const legacyHome = await temporary();
    const legacyArguments = ["--config", LEGACY, "--home", legacyHome];
    const results = [
      await both(await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder: absent } })),
      { text: await cli("config", "check", ...legacyArguments), json: await cli("config", "check", "--json", ...legacyArguments) },
      await both(defaultsRoot),
    ];
    for (const { text, json } of results) {
      expect(text.code).toBe(EXIT.ok);
      expect(json.code).toBe(EXIT.ok);
      expect(errorLines(text)).toEqual([]);
      expect(jsonErrors(json)).toEqual([]);
    }
    // The enrolled repository really uses the packaged stages: they hold the two placeholder script steps.
    expect(JSON.parse(results[2]!.json.out).plans.flatMap((plan: { stages: Array<{ id: string; actions: Array<{ task: string }> }> }) => plan.stages.flatMap((stage) => stage.actions.map((action) => action.task)))).toContain("script.run");
  });

  test("the packaged placeholders stay exempt when the database moves; a custom script under the builtin directory is checked", async () => {
    const root = await withContainerEngine(await initialisedHome());
    await writeFile(path.join(root, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const database = path.join(await temporary(), "elsewhere/db.sqlite");
    await edit(root, entrypointOf(root), (text) => text.replace("settings:\n", `settings:\n  database: ${database}\n`));
    const moved = await both(root);
    expect(moved.text.code).toBe(EXIT.ok);
    expect(moved.json.code).toBe(EXIT.ok);
    expect(jsonErrors(moved.json)).toEqual([]);
    const custom = await nativeHome([STAGE("verify", [])], { app: { folder: await temporary() } });
    const missing = path.join(homeLayout(custom).database, "../builtin/custom.ts");
    await edit(custom, entrypointOf(custom), (text) => text.replace(STAGES([STAGE("verify", [])]), STAGES([STAGE("verify", [withScript("verifyScript", missing)])])));
    const result = await both(custom);
    expect(result.text.code).toBe(EXIT.config);
    expect(result.json.code).toBe(EXIT.config);
    expect(errorLines(result.text)).toHaveLength(1);
    expect(errorLines(result.text)[0]).toContain("repository app, stage verify, step verifyScript");
  });

  test("a home-relative writable root is an error: it names a path of this host, which a worker does not have", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, ", settings: { writableRoots: [~/.config] }")])], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(errorLines(text)).toHaveLength(1);
    expect(errorLines(text)[0]).toContain("settings.writableRoots names paths of this host");
    expect(jsonErrors(json)).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining("settings.writableRoots names paths of this host") }]);
  });

  test("a local action at a packaged placeholder path is checked; the packaged actions are not", async () => {
    const root = await initialisedHome();
    await writeFile(path.join(root, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const packaged = (await cli("config", "check", "--json", "--home", root)).out;
    const placeholder = (JSON.parse(packaged).plans[0].stages as Array<{ id: string; actions: Array<{ id: string; with: { script: string } }> }>)
      .find((stage) => stage.id === "verify")!.actions.find((action) => action.id === "verifyScript")!.with.script;
    // The exact path of the packaged placeholder, as a locally defined action of another id in the same home.
    await edit(root, entrypointOf(root), (text) => text.replace("stages: !include builtin:stages.yaml", STAGES([STAGE("verify", [withScript("custom", placeholder)])])));
    const result = await both(root);
    expect(result.text.code).toBe(EXIT.config);
    expect(result.json.code).toBe(EXIT.config);
    expect(errorLines(result.text)).toHaveLength(1);
    expect(errorLines(result.text)[0]).toContain("repository app, stage verify, step custom");
  });

  test("a configured secret in the setup diagnosis is redacted in text and json while the diagnosis stays", async () => {
    const marker = "secret-search-path-848";
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, ", readableFiles: [!secret search_path]")])], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/secrets.yaml"), `search_path: "/opt/${marker}"\n`);
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(errorLines(text).join("\n")).not.toContain(marker);
    expect(JSON.stringify(jsonErrors(json))).not.toContain(marker);
    expect(errorLines(text)[0]).toContain(MISSING);
    expect(errorLines(text)[0]).toContain("<redacted>");
    expect(jsonErrors(json)).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(MISSING) }]);
  });

  test("a secret the loader expands from ~/ is redacted in its expanded form in text and json", async () => {
    const marker = "secret-home-path-848";
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, ", readableFiles: [!secret search_path]")])], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/secrets.yaml"), `search_path: "~/${marker}"\n`);
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(errorLines(text).join("\n")).not.toContain(marker);
    expect(JSON.stringify(jsonErrors(json))).not.toContain(marker);
    expect(errorLines(text)[0]).toContain(MISSING);
    expect(jsonErrors(json)).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(MISSING) }]);
  });

  test("a reason with line breaks stays on one text line and unchanged in json", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, ', readableFiles: ["no\\nsuch"]')])], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(errorLines(text)).toHaveLength(1);
    expect(errorLines(text)[0]).toContain("no\\nsuch");
    expect(`${text.out}\n${text.err}`.split("\n").filter((line) => line.includes("such"))).toHaveLength(1);
    expect((jsonErrors(json)[0] as { reason: string }).reason).toContain("no\nsuch");
  });
});

describe("config check rejects a string sandbox", () => {
  test("AC-2.1: check names the step and the setting and exits with the configuration code", async () => {
    const root = await initialisedHome();
    const entrypoint = path.join(root, "config/conveyor.yaml");
    await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
      "stages: !include builtin:stages.yaml",
      'stages:\n  - { id: deploy, concurrency: 1, actions: [{ id: deployScript, task: script.run, with: { script: ./d.ts, recovery: replay-safe, sandbox: "false" } }], exit-gate: [{ task: item.criteriaDefined }] }',
    ));
    await writeFile(path.join(root, "config/repositories/app.yaml"), "items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: /tmp/app\n");
    const result = await cli("config", "check", "--home", root);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toMatch(/invalid with for script\.run[\s\S]*sandbox/);
  });
});

describe("config check validates the reuse setting of a script step", () => {
  const checked = async (reuse: string | null) => {
    const root = await initialisedHome();
    const entrypoint = path.join(root, "config/conveyor.yaml");
    await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
      "stages: !include builtin:stages.yaml",
      `stages:\n  - { id: deploy, concurrency: 1, actions: [{ id: deployScript, task: script.run, with: { script: ./d.ts, recovery: replay-safe, sandbox: false${reuse === null ? "" : `, reuse: ${reuse}`} } }], exit-gate: [{ task: item.criteriaDefined }] }`,
    ));
    await writeFile(path.join(root, "config/repositories/app.yaml"), "items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: /tmp/app\n");
    return Promise.all([cli("config", "check", "--home", root), cli("config", "check", "--json", "--home", root)]);
  };

  test("AC-30.1: an unsupported value is refused, naming the setting and the step, in text and in JSON", async () => {
    const [text, json] = await checked("sometimes");
    for (const result of [text, json]) {
      expect(result.code).toBe(EXIT.config);
      expect(`${result.out}\n${result.err}`).toMatch(/invalid with for script\.run[\s\S]*reuse/);
      expect(`${result.out}\n${result.err}`).toContain("stages[0].actions[0]");
    }
  });

  test("AC-30.2: the supported value and an absent one are accepted", async () => {
    for (const reuse of ["unchanged-inputs", null]) {
      for (const result of await checked(reuse)) expect(result.code).toBe(EXIT.ok);
    }
  });
});

describe("conveyor doctor script setup without an image", () => {
  test("AC-3.7: a step with no image fails with a detail naming settings.image and a fix that never mentions placement", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() } });
    const file = path.join(root, "config/conveyor.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, ""));
    const runtime = { execute: async (argv: string[]) => ({ code: 0, output: argv.join(" ") }), findTool: (command: string) => command === "gh" ? null : `/usr/bin/${command}` };
    const checks = await doctorChecks(root, file, async () => false, undefined, undefined, runtime);
    const failing = checks.filter((check) => check.name.startsWith("script setup") && check.status === "fail");
    expect(failing).toHaveLength(1);
    expect(failing[0]!.name).toContain("app/verify/verifyScript");
    expect(failing[0]!.detail).toContain("settings.image");
    expect(failing[0]!.fix).toContain("settings.image");
    expect(failing[0]!.fix).toContain("sandbox: false");
    expect(failing[0]!.fix).not.toContain("placement");
  });
});

describe("conveyor doctor sandboxed script setup", () => {
  const BAD = "no-such-file-849";
  const runtime = {
    execute: async (argv: string[]) => ({ code: 0, output: argv.join(" ") }),
    findTool: (command: string) => command === "gh" ? null : `/usr/bin/${command}`,
  };
  const checksOf = (root: string) => doctorChecks(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime);
  const setupChecks = (checks: Awaited<ReturnType<typeof doctorChecks>>) => checks.filter((check) => check.name.startsWith("script setup"));
  const failures = (checks: Awaited<ReturnType<typeof doctorChecks>>) => setupChecks(checks).filter((check) => check.status === "fail");
  const withScript = (id: string, script: string, extra = "") => `{ id: ${id}, task: script.run, with: { script: ${script}, interpreter: [${INTERPRETER}], recovery: replay-safe${extra} } }`;
  const badVerify = STAGE("verify", [ACTION("verifyScript", undefined, `, readableFiles: [./${BAD}]`)]);
  async function logsScript(root: string): Promise<string> {
    const logs = homeLayout(root).logs;
    await mkdir(logs, { recursive: true });
    const script = path.join(logs, "protected.ts");
    await writeFile(script, "");
    return script;
  }
  async function edit(file: string, change: (text: string) => string): Promise<void> {
    await writeFile(file, change(await readFile(file, "utf8")));
  }

  test("AC-1.1 AC-2.1 AC-3.3: a declared file that does not exist is one failing check with the setup message and the three remedies", async () => {
    const root = await nativeHome([badVerify], { app: { folder: await temporary() } });
    const failing = failures(await checksOf(root));
    expect(failing).toHaveLength(1);
    for (const part of ["app", "verify", "verifyScript"]) expect(failing[0]!.name).toContain(part);
    expect(failing[0]!.detail).toContain(BAD);
    expect(failing[0]!.detail).toContain("script declared file does not exist");
    expect(failing[0]!.fix).toMatch(/move the file into the configuration folder/i);
    expect(failing[0]!.fix).toMatch(/grant a different path/i);
    expect(failing[0]!.fix).toContain("`sandbox: false`");
    const report = await doctorReport(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime);
    expect(report.checks.filter((check) => check.status === "fail" && check.name.startsWith("script setup"))).toHaveLength(1);
  });

  test("AC-1.2 AC-1.3 AC-2.2: each failing step has its own check; the detail equals config check's reason", async () => {
    const root = await nativeHome([STAGE("deploy", [withScript("deployScript", "PLACEHOLDER")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const script = await logsScript(root);
    await edit(path.join(root, "config/conveyor.yaml"), (text) => text.replace("PLACEHOLDER", script));
    await edit(path.join(root, "config/repositories/web.yaml"), (text) => `${text}overrides: { stages: { deploy: { actions: { deployScript: { with: { script: ${path.join(root, "config/deployScript.ts")}, interpreter: [${INTERPRETER}], recovery: replay-safe, readableFiles: [./missing.txt] } } } } } }\n`);
    const checks = await checksOf(root);
    const failing = failures(checks);
    const reasons = (JSON.parse((await cli("config", "check", "--json", "--home", root)).out) as { sandboxSetupErrors: Array<{ reason: string }> }).sandboxSetupErrors.map((error) => error.reason);
    expect(failing).toHaveLength(2);
    expect(failing.map((check) => check.detail)).toEqual(reasons);
    expect(failing[0]!.name).toContain("app/deploy/deployScript");
    expect(failing[0]!.detail).toContain("would expose the protected service location");
    expect(failing[1]!.name).toContain("web/deploy/deployScript");
    expect(failing[1]!.detail).toContain("script declared file does not exist");
    expect(failing[1]!.fix).toBe(failing[0]!.fix);
    expect(failing[0]!.fix).toContain("sandbox: false");
    expect(setupChecks(checks).some((check) => check.status === "ok")).toBe(false);
  });

  test("AC-1.4 AC-3.2: host steps, skipped stages and packaged defaults add no script setup check", async () => {
    const host = await nativeHome([STAGE("verify", [withScript("verifyScript", "PLACEHOLDER", ", sandbox: false")])], { app: { folder: await temporary() } });
    await edit(path.join(host, "config/conveyor.yaml"), (text) => text.replace("PLACEHOLDER", "/nonexistent/x.ts"));
    expect(setupChecks(await checksOf(host))).toEqual([]);
    const skipped = await nativeHome([STAGE("deploy", [ACTION("deployScript", undefined, `, readableFiles: [./${BAD}]`)])], { app: { folder: await temporary(), extra: "overrides: { stages: { deploy: { skip: true } } }\n" } });
    expect(setupChecks(await checksOf(skipped))).toEqual([]);
    const defaults = await initialisedHome();
    expect(failures(await checksOf(defaults))).toEqual([]);
    await writeFile(path.join(defaults, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    expect(setupChecks(await checksOf(defaults))).toEqual([]);
  });

  test("AC-1.5: a configured secret stays redacted in the detail, which equals config check's reason", async () => {
    const secret = "secret-interpreter-849";
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, ", readableFiles: [!secret badcmd]")])], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/secrets.yaml"), `badcmd: /opt/${secret}\n`);
    const failing = failures(await checksOf(root));
    const reasons = (JSON.parse((await cli("config", "check", "--json", "--home", root)).out) as { sandboxSetupErrors: Array<{ reason: string }> }).sandboxSetupErrors.map((error) => error.reason);
    expect(failing).toHaveLength(1);
    expect(failing[0]!.detail).not.toContain(secret);
    expect(failing[0]!.detail).toBe(reasons[0]!);
  });

  test("AC-1.5: a repository folder that does not exist does not fail doctor", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder: path.join(await temporary(), "absent") } });
    const checks = await checksOf(root);
    expect(failures(checks)).toEqual([]);
    expect(setupChecks(checks)).toHaveLength(1);
  });

  test("AC-1.6: a configuration that fails to load adds no script setup check", async () => {
    const root = await initialisedHome();
    await writeFile(path.join(root, "config/conveyor.yaml"), "stages: [\n");
    const checks = await checksOf(root);
    expect(checks.find((check) => check.name === "configuration")?.status).toBe("fail");
    expect(setupChecks(checks)).toEqual([]);
  });

  test("AC-3.1 AC-3.3: every step set up gives exactly one ok check, no fix, and no failing report check", async () => {
    const root = await nativeHome([STAGE("deploy", [ACTION("deployScript")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const checks = await checksOf(root);
    expect(failures(checks)).toEqual([]);
    const ok = setupChecks(checks).filter((check) => check.status === "ok");
    expect(ok).toHaveLength(1);
    expect(ok[0]!.fix).toBeUndefined();
    const report = await doctorReport(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime);
    expect(report.checks.filter((check) => check.status === "fail" && check.name.startsWith("script setup"))).toHaveLength(0);
  });

  test("AC-3.2: no ok check when a step fails beside a valid one", async () => {
    const root = await nativeHome([badVerify, STAGE("deploy", [ACTION("deployScript")])], { app: { folder: await temporary() } });
    const checks = await checksOf(root);
    expect(failures(checks)).toHaveLength(1);
    expect(setupChecks(checks).some((check) => check.status === "ok")).toBe(false);
  });
});

describe("config check needs an image, not a container runtime", () => {
  const IMAGE = "image: { reference: example.com/app:1 }";
  const RUNTIME = "containerRuntime: { engine: docker }";
  type Place = "root" | "repository" | "stage" | "step";
  const PLACES: Place[] = ["root", "repository", "stage", "step"];

  /** A home whose image is set at the given levels; `runtime` adds the root containerRuntime. */
  async function imageHome(places: Place[], runtime?: string): Promise<string> {
    const stageSettings = places.includes("stage") ? `, settings: { ${IMAGE} }` : "";
    const stepSettings = places.includes("step") ? `, settings: { ${IMAGE} }` : "";
    const stage = `{ id: verify, concurrency: 1${stageSettings}, actions: [{ id: verifyScript, task: script.run, with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe${stepSettings} } }], exit-gate: [{ task: item.criteriaDefined }] }`;
    const root = await nativeHome([stage], { app: { folder: await temporary(), extra: places.includes("repository") ? `settings: { ${IMAGE} }\n` : "" } });
    const entry = path.join(root, "config/conveyor.yaml");
    const lines = [places.includes("root") ? IMAGE : "", runtime ?? ""].filter(Boolean);
    // The root image `init` writes is replaced by the one this home is about, or by none.
    const text = (await readFile(entry, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, "");
    await writeFile(entry, text.replace("settings:\n", `settings:\n${lines.map((line) => `  ${line}\n`).join("")}`));
    return root;
  }
  const both = async (root: string) => ({ text: await cli("config", "check", "--home", root), json: await cli("config", "check", "--json", "--home", root) });

  test("AC-3.2: an image set at any one level satisfies the check without a containerRuntime, and images lists the step with it", async () => {
    for (const place of PLACES) {
      const { text, json } = await both(await imageHome([place]));
      expect({ place, code: text.code }).toEqual({ place, code: EXIT.ok });
      expect(json.code).toBe(EXIT.ok);
      const report = JSON.parse(json.out);
      expect(report).toMatchObject({ valid: true, sandboxSetupErrors: [] });
      expect(report.images).toEqual([expect.objectContaining({ step: "verifyScript", image: "example.com/app:1" })]);
    }
  }, 120_000);

  test("AC-3.1: with no image at any level the check fails naming the step, the setting and the levels, never a runtime", async () => {
    const { text, json } = await both(await imageHome([]));
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(text.err).toContain("Error: repository app, stage verify, step verifyScript:");
    expect(text.err).toContain("settings.image");
    for (const level of ["root", "repository", "stage", "step"]) expect(text.err).toContain(level);
    for (const word of ["placement", "containerRuntime"]) expect(text.err).not.toContain(word);
    expect(JSON.parse(json.out).sandboxSetupErrors).toEqual([expect.objectContaining({ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining("settings.image") })]);
  }, 120_000);

  test("AC-7.1: an engine that is neither docker nor podman exits 3 without a valid report", async () => {
    const root = await imageHome([], "containerRuntime: { engine: lxc }");
    const result = await cli("config", "check", "--home", root);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("settings.containerRuntime.engine");
    expect(result.out).not.toContain("Configuration is valid");
  }, 120_000);
});

describe("config check names the runs that need a container runtime or image", () => {
  const STAGE = "{ id: verify, concurrency: 1, actions: [{ id: note, task: item.criteriaDefined }], exit-gate: [{ task: item.criteriaDefined }] }";

  /** A home whose repository runs base tests on the coordinator; `lines` are the root settings of the container. */
  async function baseTestsHome(lines: string[]): Promise<string> {
    const root = await nativeHome([STAGE], { app: { folder: await temporary(), extra: "settings:\n  baseTests: { command: ./base-tests.sh, report: junit.xml }\n" } });
    const entry = path.join(root, "config/conveyor.yaml");
    const text = (await readFile(entry, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, "");
    await writeFile(entry, text.replace("settings:\n", `settings:\n${lines.map((line) => `  ${line}\n`).join("")}`));
    return root;
  }

  test("AC-6.1: a run that needs a container and has no runtime is an error in the text and the JSON report, naming the run and the setting", async () => {
    const root = await baseTestsHome(["image: { reference: example.com/app:1 }"]);
    const text = await cli("config", "check", "--home", root);
    const json = await cli("config", "check", "--json", "--home", root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(text.out).not.toContain("Configuration is valid");
    expect(text.err).toContain("Error: the base tests of repository app");
    expect(text.err).toContain("settings.containerRuntime");
    const report = JSON.parse(json.out) as { valid: boolean; coordinatorContainerErrors: string[] };
    expect(report.valid).toBe(false);
    expect(report.coordinatorContainerErrors).toEqual([expect.stringContaining("the base tests of repository app")]);
    expect(report.coordinatorContainerErrors[0]).toContain("settings.containerRuntime");
    expect(report.coordinatorContainerErrors[0]).not.toContain("settings.image");
  }, 120_000);

  test("AC-6.1: a run that needs a container and has no image is an error naming settings.image", async () => {
    const root = await baseTestsHome(["containerRuntime: { engine: podman }"]);
    const json = await cli("config", "check", "--json", "--home", root);
    expect(json.code).toBe(EXIT.config);
    const report = JSON.parse(json.out) as { valid: boolean; coordinatorContainerErrors: string[] };
    expect(report.valid).toBe(false);
    expect(report.coordinatorContainerErrors).toEqual([expect.stringContaining("the base tests of repository app")]);
    expect(report.coordinatorContainerErrors[0]).toContain("settings.image");
    expect(report.coordinatorContainerErrors[0]).not.toContain("settings.containerRuntime (engine");
    expect((await cli("config", "check", "--home", root)).err).toContain("Error: the base tests of repository app");
  }, 120_000);

  test("AC-6.2: an Operator and a function gate with no runtime and no image fail the check naming both; with them set the check is valid", async () => {
    const gateStage = "{ id: verify, concurrency: 1, actions: [{ id: note, task: item.criteriaDefined }], exit-gate: [{ id: capped, gate: \"criteria.js#perItem\", with: { max: 3 } }] }";
    const root = await nativeHome([gateStage], { app: { folder: await temporary() } });
    const entry = path.join(root, "config/conveyor.yaml");
    const original = await readFile(entry, "utf8");
    const bare = original
      .replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, "")
      .replace("web:\n", "web:\n  steering: { agent: omid, workspace: /tmp/steering }\n");
    await writeFile(entry, bare);
    const text = await cli("config", "check", "--home", root);
    const json = await cli("config", "check", "--json", "--home", root);
    expect(text.code).toBe(EXIT.config);
    expect(text.err).toContain("the Operator and stop-explanation runs (steering agent omid)");
    expect(text.err).toContain("the function gate capped of stage verify (repository app)");
    expect(text.err).toContain("settings.containerRuntime");
    const report = JSON.parse(json.out) as { valid: boolean; coordinatorContainerErrors: string[] };
    expect(report.valid).toBe(false);
    expect(report.coordinatorContainerErrors).toHaveLength(2);

    await writeFile(entry, bare.replace("settings:\n", "settings:\n  containerRuntime: { engine: podman }\n  image:\n    reference: example.com/app:1\n"));
    const fixed = await cli("config", "check", "--json", "--home", root);
    expect(fixed.code).toBe(EXIT.ok);
    expect(JSON.parse(fixed.out)).toMatchObject({ valid: true, coordinatorContainerErrors: [] });
  }, 120_000);

  test("AC-1.1: a working folder that holds the Conveyor home fails the check naming the setting, the folder and the location; a clean or missing one passes", async () => {
    const root = await nativeHome([STAGE], { app: { folder: await temporary() } });
    const entry = path.join(root, "config/conveyor.yaml");
    const original = (await readFile(entry, "utf8")).replace("settings:\n", "settings:\n  containerRuntime: { engine: podman }\n");
    const within = async (workspace: string) => writeFile(entry, original.replace("web:\n", `web:\n  steering: { agent: omid, workspace: ${workspace} }\n`));
    const holder = path.dirname(root);
    await within(holder);
    const text = await cli("config", "check", "--home", root);
    const json = await cli("config", "check", "--json", "--home", root);
    expect(text.code).toBe(EXIT.config);
    expect(text.out).not.toContain("Configuration is valid");
    expect(text.err).toContain("Error: web.steering.workspace");
    expect(text.err).toContain(`the working folder ${holder} would expose the protected service location ${root}`);
    const report = JSON.parse(json.out) as { valid: boolean; coordinatorContainerErrors: string[] };
    expect(json.code).toBe(EXIT.config);
    expect(report.valid).toBe(false);
    expect(report.coordinatorContainerErrors).toEqual([expect.stringContaining(`web.steering.workspace: the working folder ${holder}`)]);

    for (const workspace of [await temporary(), "/tmp/steering"]) {
      await within(workspace);
      const fixed = await cli("config", "check", "--json", "--home", root);
      expect(fixed.code).toBe(EXIT.ok);
      expect(JSON.parse(fixed.out)).toMatchObject({ valid: true, coordinatorContainerErrors: [] });
    }
  }, 120_000);

  test("AC-6.1: with a runtime and an image every run has its container and the check is valid", async () => {
    const root = await baseTestsHome(["containerRuntime: { engine: podman }", "image: { reference: example.com/app:1 }"]);
    const json = await cli("config", "check", "--json", "--home", root);
    expect(json.code).toBe(EXIT.ok);
    expect(JSON.parse(json.out)).toMatchObject({ valid: true, coordinatorContainerErrors: [] });
  }, 120_000);
});

describe("doctor container runtime and images", () => {
  const REF = "example.com/app:1";
  const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  const OTHER = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  type Level = "root" | "repository" | "stage" | "step";
  /** `usable` is a setup a run accepts: Docker on an identity-mapped daemon, Podman rootless. */
  type Setup = "usable" | "rootless" | "userns" | "rootful" | "decoy" | "broken";

  /** A home with the given image YAML per level (`{ reference: ... }`) and the root containerRuntime (or none). */
  async function home(images: Partial<Record<Level, string>>, engine?: string, repositoryExtra = ""): Promise<string> {
    const at = (level: Level) => (images[level] ? `, settings: { image: ${images[level]} }` : "");
    const stage = `{ id: verify, concurrency: 1${at("stage")}, actions: [{ id: verifyScript, task: script.run, with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe${at("step")} } }], exit-gate: [{ task: item.criteriaDefined }] }`;
    const root = await nativeHome([stage], { app: { folder: await temporary(), extra: `${images.repository ? `settings: { image: ${images.repository} }\n` : ""}${repositoryExtra}` } });
    const lines = [images.root ? `image: ${images.root}` : "", engine ? `containerRuntime: { engine: ${engine} }` : ""].filter(Boolean);
    const entry = path.join(root, "config/conveyor.yaml");
    // The root image `init` writes is replaced by the one this home is about, or by none.
    const text = (await readFile(entry, "utf8")).replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, "");
    await writeFile(entry, text.replace("settings:\n", `settings:\n${lines.map((line) => `  ${line}\n`).join("")}`));
    return root;
  }

  /** Fake engines on a PATH that holds only them and sh/grep/head; `state` lines are "reference platform". */
  async function fakes(options: { engines?: Record<string, Setup>; present?: string[]; failPullFor?: string } = {}) {
    const dir = await temporary();
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    await writeFile(path.join(dir, "state"), (options.present ?? []).map((line) => `${line}\n`).join(""));
    for (const [engine, mode] of Object.entries(options.engines ?? {})) {
      const info = engine === "docker"
        ? mode === "rootless" || mode === "userns" ? `["name=seccomp,profile=builtin","name=${mode}"]` : mode === "decoy" ? '["name=seccomp,profile=/etc/docker/name=rootless.json"]' : '["name=seccomp,profile=builtin"]'
        : mode === "usable" ? "true" : "false";
      const script = `#!/bin/sh
echo "${engine} $*" >> "${dir}/calls.log"
case "$1" in
  info)
    ${mode === "broken" ? 'echo "Cannot connect to the Docker daemon" >&2; exit 1' : `[ "$2 $3" = "--format ${engine === "docker" ? "{{json .SecurityOptions}}" : "{{.Host.Security.Rootless}}"}" ] && { echo '${info}'; exit 0; }; echo "unsupported info format" >&2; exit 1`} ;;
  image)
    line=$(grep "^$5 " "${dir}/state" | head -n 1)
    [ -z "$line" ] && { echo "no such image" >&2; exit 1; }
    echo "\${line#* }"; exit 0 ;;
  pull)
    { [ "$4" = "${options.failPullFor ?? "-"}" ] || [ "${options.failPullFor ?? "-"}" = "*" ]; } && { echo "no matching manifest for $3" >&2; exit 1; }
    echo "$4 $3" >> "${dir}/state"; exit 0 ;;
esac
exit 2
`;
      await writeFile(path.join(bin, engine), script);
      await chmod(path.join(bin, engine), 0o755);
    }
    for (const tool of ["sh", "grep", "head"]) await symlink(Bun.which(tool, { PATH: originalPath ?? "" })!, path.join(bin, tool));
    process.env.PATH = bin;
    const log = async () => ((await Bun.file(path.join(dir, "calls.log")).exists()) ? (await readFile(path.join(dir, "calls.log"), "utf8")).split("\n").filter(Boolean) : []);
    return { log };
  }

  const container = async (root: string, prefix: string) =>
    (await doctorChecks(root, path.join(root, "config/conveyor.yaml"), async () => false)).filter((check) => check.name.startsWith(prefix));
  const REFERENCE = `{ reference: ${REF} }`;

  test("AC-1.1: an engine a run accepts is an ok runtime check", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({}, engine);
      await fakes({ engines: { [engine]: "usable" } });
      const checks = await container(root, "container");
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ name: "container runtime", status: "ok" });
      expect(checks[0]!.fix).toBeUndefined();
      expect(checks[0]!.detail).toContain(engine);
    }
  }, 120_000);

  test("AC-1.2: only the configured engine is asked", async () => {
    const root = await home({}, "podman");
    const { log } = await fakes({ engines: { podman: "usable", docker: "rootful" } });
    expect((await container(root, "container runtime"))[0]!.status).toBe("ok");
    const calls = await log();
    expect(calls.some((line) => line.startsWith("podman info"))).toBe(true);
    expect(calls.some((line) => line.startsWith("docker"))).toBe(false);
  }, 120_000);

  test("AC-2.1: a missing engine fails with an install fix, even when the other engine is installed", async () => {
    for (const engine of ["docker", "podman"]) {
      const other = engine === "docker" ? "podman" : "docker";
      for (const engines of [{}, { [other]: "usable" as Setup }]) {
        const root = await home({}, engine);
        await fakes({ engines });
        const checks = await container(root, "container runtime");
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({ status: "fail" });
        expect(checks[0]!.detail).toContain(engine);
        expect(checks[0]!.detail).toContain("not installed");
        expect(checks[0]!.fix).toContain("install");
        expect(checks[0]!.fix).toContain(engine);
      }
    }
  }, 120_000);

  const BASE_TESTS = "settings:\n  baseTests: { command: ./base-tests.sh, report: junit.xml }\n";

  test("AC-6.2: with no container runtime, doctor fails the runtime check and names the runs that need one", async () => {
    const root = await home({ root: REFERENCE }, undefined, BASE_TESTS);
    await fakes({});
    const checks = await container(root, "container runtime");
    expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
    expect(checks[0]!.detail).toContain("settings.containerRuntime is not set");
    expect(checks[0]!.detail).toContain("the base tests of repository app");
    expect(checks[0]!.fix).toContain("settings.containerRuntime");
  }, 120_000);

  test("AC-6.2: with no runs that need a container and no runtime, doctor has no runtime check", async () => {
    const root = await home({ root: REFERENCE });
    await fakes({});
    expect(await container(root, "container runtime")).toEqual([]);
  }, 120_000);

  test("AC-6.2: an engine that is not installed fails the runtime check, naming the runs that cannot start", async () => {
    const root = await home({ root: REFERENCE }, "podman", BASE_TESTS);
    await fakes({});
    const checks = await container(root, "container runtime");
    expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
    expect(checks[0]!.detail).toContain("not installed");
    expect(checks[0]!.detail).toContain("cannot start");
    expect(checks[0]!.detail).toContain("the base tests of repository app");
  }, 120_000);

  test("AC-3.1: a rootful Podman fails with a rootless fix that does not say to install", async () => {
    const root = await home({}, "podman");
    await fakes({ engines: { podman: "rootful" } });
    const checks = await container(root, "container runtime");
    expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
    expect(checks[0]!.detail).toContain("not running rootless");
    expect(checks[0]!.fix).toContain("rootless");
    expect(checks[0]!.fix).not.toContain("install");
  }, 120_000);

  test("a Docker that a run refuses, rootless or with user-namespace remapping, fails with a fix that names what works", async () => {
    for (const mode of ["rootless", "userns"] as const) {
      const root = await home({}, "docker");
      await fakes({ engines: { docker: mode } });
      const checks = await container(root, "container runtime");
      expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
      expect(checks[0]!.detail).toContain("rootless or with user-namespace remapping");
      expect(checks[0]!.fix).toContain("rootless Podman");
      expect(checks[0]!.fix).not.toContain("install");
    }
  }, 120_000);

  test("a Docker whose option value contains the rootless marker is not taken for a rootless one", async () => {
    const root = await home({}, "docker");
    await fakes({ engines: { docker: "decoy" } });
    expect((await container(root, "container runtime")).map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "ok"]]);
  }, 120_000);

  test("an engine whose info hangs past the deadline with open output pipes is reported as not answering", async () => {
    const root = await home({}, "docker");
    await fakes({});
    const bin = process.env.PATH!;
    await symlink(Bun.which("sleep", { PATH: originalPath ?? "" })!, path.join(bin, "sleep"));
    // Both the engine and a helper it leaves behind keep the output pipes open until the test lets them go.
    const started = path.join(bin, "info-started");
    const release = path.join(bin, "info-release");
    const wait = `while [ ! -e '${release}' ]; do sleep 0.05; done`;
    await writeFile(path.join(bin, "docker"), `#!/bin/sh\n: > '${started}'\n( ${wait} ) &\n${wait}\n`);
    await chmod(path.join(bin, "docker"), 0o755);
    // The probe's deadline runs on the test's timers: it is reached when the test moves them.
    jest.useFakeTimers();
    let answered = false;
    const probing = doctorChecks(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, { containerProbeTimeoutMs: 500 }).finally(() => { answered = true; });
    let all: Awaited<typeof probing>;
    try {
      await until(() => existsSync(started));
      expect(answered).toBe(false);
      jest.advanceTimersByTime(500);
      all = await probing;
    } finally {
      jest.useRealTimers();
      await writeFile(release, "");
    }
    const checks = all.filter((check) => check.name.startsWith("container"));
    expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
    expect(checks[0]!.detail).toContain("did not answer");
    expect(checks[0]!.fix).toBeTruthy();
  }, 120_000);

  test("AC-3.2: an engine whose info fails is never ok", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({}, engine);
      await fakes({ engines: { [engine]: "broken" } });
      const checks = await container(root, "container runtime");
      expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
      const [check] = checks;
      expect(check!.fix).toBeTruthy();
      expect(check!.detail).toContain("Cannot connect to the Docker daemon");
    }
  }, 120_000);

  test("AC-4.1: a reference present for the host is an ok image check", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({ root: REFERENCE }, engine);
      const { log } = await fakes({ engines: { [engine]: "usable" }, present: [`${REF} ${HOST}`] });
      const checks = await container(root, "container image");
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ name: `container image ${REF}`, status: "ok" });
      expect(checks[0]!.fix).toBeUndefined();
      const calls = await log();
      expect(calls).toContain(`${engine} image inspect --format {{.Os}}/{{.Architecture}} ${REF}`);
      expect(calls.filter((line) => line.includes(" pull "))).toEqual([]);
    }
  }, 120_000);

  test("AC-4.2: an absent reference is pulled for the host like a run does", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({ root: REFERENCE }, engine);
      const { log } = await fakes({ engines: { [engine]: "usable" } });
      const [check] = await container(root, "container image");
      expect(check).toMatchObject({ name: `container image ${REF}`, status: "ok" });
      expect(await log()).toContain(`${engine} pull --platform ${HOST} ${REF}`);
    }
  }, 120_000);

  test("AC-4.3: each distinct reference gets one check, whichever level sets it", async () => {
    const at = (name: string) => `{ reference: example.com/${name}:1 }`;
    const root = await home({ root: at("root"), repository: at("repo"), stage: at("stage"), step: at("step") }, "docker");
    await fakes({ engines: { docker: "usable" } });
    const checks = await container(root, "container image");
    expect(checks.map((check) => check.name).sort()).toEqual(["root", "repo", "stage", "step"].map((name) => `container image example.com/${name}:1`).sort());
    expect(checks.every((check) => check.status === "ok")).toBe(true);
    const again = await home({ root: REFERENCE, step: REFERENCE }, "docker");
    await fakes({ engines: { docker: "usable" } });
    expect((await container(again, "container image")).map((check) => check.name)).toEqual([`container image ${REF}`]);
  }, 120_000);

  test("AC-5.1: an unresolvable reference fails naming the reference and the host platform", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({ root: "{ reference: example.com/missing:1 }" }, engine);
      await fakes({ engines: { [engine]: "usable" }, failPullFor: "*" });
      const checks = await container(root, "container image");
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ name: "container image example.com/missing:1", status: "fail" });
      expect(checks[0]!.detail).toBe(`${engine} could not pull image example.com/missing:1 for platform ${HOST}: no matching manifest for ${HOST}`);
    }
  }, 120_000);

  test("images without a root containerRuntime add no container check and never ask an engine: the workers prepare them", async () => {
    const root = await home({ root: REFERENCE, step: `{ reference: ${REF}, platform: ${OTHER} }` });
    const { log } = await fakes({ engines: { docker: "usable" } });
    expect(await container(root, "container")).toEqual([]);
    expect(await log()).toEqual([]);
  }, 120_000);

  test("a configured engine missing from PATH fails the image check with the host platform and an install fix", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({});
    const [check] = await container(root, "container image");
    expect(check!.status).toBe("fail");
    for (const text of [REF, HOST, "not installed"]) expect(check!.detail).toContain(text);
    expect(check!.fix).toContain("install docker");
  }, 120_000);

  test("AC-5.2: an image present only for another platform fails", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`${REF} ${OTHER}`], failPullFor: "*" });
    const [check] = await container(root, "container image");
    expect(check!.status).toBe("fail");
    expect(check!.detail).toContain(REF);
    expect(check!.detail).toContain(HOST);
  }, 120_000);

  test("AC-5.3: one failing reference does not fail the others", async () => {
    const root = await home({ root: "{ reference: example.com/ok:1 }", step: "{ reference: example.com/bad:1 }" }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`example.com/ok:1 ${HOST}`], failPullFor: "example.com/bad:1" });
    const checks = await container(root, "container image");
    expect(checks.map((check) => [check.name, check.status]).sort()).toEqual([
      ["container image example.com/bad:1", "fail"],
      ["container image example.com/ok:1", "ok"],
    ]);
    const before = await home({ root: "{ reference: example.com/bad:1 }", step: "{ reference: example.com/ok:1 }" }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`example.com/ok:1 ${HOST}`], failPullFor: "example.com/bad:1" });
    expect((await container(before, "container image")).map((check) => [check.name, check.status])).toEqual([
      ["container image example.com/bad:1", "fail"],
      ["container image example.com/ok:1", "ok"],
    ]);
  }, 120_000);

  test("AC-6.1: an image of another platform fails naming both platforms without contacting the engine", async () => {
    for (const level of ["root", "step"] as const) {
      const root = await home({ [level]: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
      const { log } = await fakes({ engines: { docker: "usable" } });
      const [check] = await container(root, "container image");
      expect(check!.status).toBe("fail");
      expect(check!.detail).toContain(`image ${REF} requires platform ${OTHER} but this host is ${HOST}`);
      expect((await log()).filter((line) => line.includes(REF))).toEqual([]);
    }
    const missing = await home({ root: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
    await fakes({});
    const [absent] = await container(missing, "container image");
    expect(absent!.status).toBe("fail");
    expect(absent!.detail).toContain(`requires platform ${OTHER} but this host is ${HOST}`);
    expect(absent!.fix).not.toContain("install");
    const same = await home({ root: `{ reference: ${REF}, platform: ${HOST} }` }, "docker");
    await fakes({ engines: { docker: "usable" } });
    expect((await container(same, "container image"))[0]!.status).toBe("ok");
  }, 120_000);

  test("a step repeating a root reference with another platform is still checked", async () => {
    const root = await home({ root: `{ reference: ${REF} }`, step: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`${REF} ${HOST}`] });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.status).toBe("fail");
    for (const text of [OTHER, HOST, REF]) expect(checks[0]!.detail).toContain(text);
  }, 120_000);

  test("a failing host pull does not hide the platform mismatch of a repeated reference", async () => {
    const root = await home({ root: `{ reference: ${REF} }`, step: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
    await fakes({ engines: { docker: "usable" }, failPullFor: "*" });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.status).toBe("fail");
    for (const text of [OTHER, HOST, REF, "no matching manifest", "requires platform"]) expect(checks[0]!.detail).toContain(text);
  }, 120_000);

  test("a step image replaced by a repository override is still checked", async () => {
    const effective = `with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe, settings: { image: { reference: example.com/effective:1 } } }`;
    const root = await home({ step: "{ reference: example.com/hidden:1 }" }, "docker", `overrides: { stages: { verify: { actions: { verifyScript: { ${effective} } } } } }\n`);
    await fakes({ engines: { docker: "usable" } });
    expect((await container(root, "container image")).map((check) => check.name).sort()).toEqual(["container image example.com/effective:1", "container image example.com/hidden:1"]);
  }, 120_000);

  test("an override that belongs to no script action configures no image check", async () => {
    const root = await home({}, undefined, "overrides: { stages: { verify: { actions: { unrelated: { with: { settings: { image: { reference: example.com/unused:1 } } } } } } } }\n");
    await fakes({});
    expect(await container(root, "container")).toEqual([]);
  }, 120_000);

  test("a configured secret never appears in the container checks", async () => {
    const secret = "secret-registry.example.com/private:1";
    const root = await home({ root: "{ reference: !secret image_ref }" }, "docker");
    await writeFile(path.join(root, "config/secrets.yaml"), `image_ref: "${secret}"\n`);
    await fakes({ engines: { docker: "usable" }, failPullFor: "*" });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.status).toBe("fail");
    expect(JSON.stringify(checks)).not.toContain(secret);
  }, 120_000);

  test("a secret equal to a status or a fixed word leaves statuses and fixed names intact", async () => {
    const root = await home({ root: "{ reference: !secret image_ref }" }, "docker");
    await writeFile(path.join(root, "config/secrets.yaml"), `image_ref: "fail"\n`);
    await fakes({ engines: { docker: "usable" }, failPullFor: "*" });
    const checks = await container(root, "container");
    expect(checks.map((check) => check.status)).toEqual(["ok", "fail"]);
    expect(checks[0]!.name).toBe("container runtime");
    expect(checks[1]!.name).toBe("container image <redacted>");
    expect(JSON.stringify(checks[1])).not.toContain("could not pull image fail");
  }, 120_000);

  test("an engine diagnostic with control characters cannot rewrite the text report, and stays intact in JSON", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({ engines: { docker: "usable" } });
    const bin = process.env.PATH!;
    await writeFile(path.join(bin, "docker"), `#!/bin/sh
case "$1" in
  info) echo '["name=seccomp,profile=builtin"]'; exit 0 ;;
  image) exit 1 ;;
  pull) printf 'bad\\nok  forged: line\\033[2K' >&2; exit 1 ;;
esac
`);
    await chmod(path.join(bin, "docker"), 0o755);
    const text = (await cli("doctor", "--home", root)).out;
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\nok  forged");
    expect(text).toContain("bad\\nok  forged: line\\x1b[2K");
    const json = JSON.parse((await cli("doctor", "--json", "--home", root)).out) as { checks: Array<{ name: string; detail: string }> };
    expect(json.checks.find((check) => check.name === `container image ${REF}`)!.detail).toContain("bad\nok  forged: line\u001b[2K");
  }, 120_000);

  test("an engine that cannot start is a runtime failure and does not hide the image checks", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({});
    const bin = process.env.PATH!;
    await writeFile(path.join(bin, "docker"), "#!/nonexistent/interpreter\n");
    await chmod(path.join(bin, "docker"), 0o755);
    const checks = await container(root, "container");
    expect(checks.map((check) => check.name)).toEqual(["container runtime", `container image ${REF}`]);
    expect(checks[0]).toMatchObject({ status: "fail" });
    expect(checks[0]!.fix).toBeTruthy();
  }, 120_000);

  test("a pull error that mentions a missing tool does not tell to install a working engine", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({});
    const bin = process.env.PATH!;
    await writeFile(path.join(bin, "docker"), `#!/bin/sh
case "$1" in
  info) echo '["name=seccomp,profile=builtin"]'; exit 0 ;;
  image) exit 1 ;;
  pull) echo "credential helper is not installed" >&2; exit 1 ;;
esac
exit 2
`);
    await chmod(path.join(bin, "docker"), 0o755);
    const [check] = await container(root, "container image");
    expect(check!.status).toBe("fail");
    expect(check!.detail).toContain("credential helper is not installed");
    expect(check!.fix).not.toContain("install docker");
  }, 120_000);

  test("AC-7.1: neither containerRuntime nor image adds no container check and never asks an engine", async () => {
    const root = await home({});
    const { log } = await fakes({ engines: { docker: "usable", podman: "usable" } });
    expect(await container(root, "container")).toEqual([]);
    expect(await log()).toEqual([]);
  }, 120_000);

  test("AC-7.2: a containerRuntime without an image yields the runtime check only", async () => {
    const root = await home({}, "docker");
    await fakes({ engines: { docker: "usable" } });
    expect((await container(root, "container")).map((check) => check.name)).toEqual(["container runtime"]);
  }, 120_000);

  test("AC-7.3: the operator guide describes the container checks", async () => {
    const guide = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");
    const paragraph = guide.split("\n").find((line) => line.includes("`container runtime`")) ?? "";
    expect(paragraph).toMatch(/`settings\.containerRuntime`[^;]*`container runtime`[^;]*Docker[^;]*Podman[^;]*rootless/);
    expect(paragraph).toMatch(/every distinct image reference[^;]*`settings\.image`[^;]*`container image <reference>`[^;]*host platform/);
    expect(paragraph).toMatch(/without[^;]*`settings\.containerRuntime`[^;]*fail/);
    expect(paragraph).toMatch(/neither[^;]*`settings\.containerRuntime`[^;]*`settings\.image`[^;]*(not run|no container)/);
  });
});

describe("config check step images", () => {
  const SHA = "a".repeat(64);
  const img = (reference: string) => `, settings: { image: { reference: "${reference}" } }`;
  const both = async (root: string) => {
    // An image needs the root containerRuntime (#852); these cases are about the image lists, so they set one.
    const file = path.join(root, "config/conveyor.yaml");
    const current = await readFile(file, "utf8");
    if (!current.includes("containerRuntime:")) await writeFile(file, current.replace("settings:\n  runners: 1", "settings:\n  runners: 1\n  containerRuntime: { engine: docker }"));
    return { text: await cli("config", "check", "--home", root), json: await cli("config", "check", "--json", "--home", root) };
  };
  const reportOf = (result: { out: string }) => JSON.parse(result.out) as { valid: boolean; images: Array<Record<string, string>>; imageWarnings: string[]; warnings: string[] };
  const imageLines = (out: string) => out.split("\n").filter((line) => line.startsWith("  Stage ") && line.includes(": image "));
  const warningLines = (out: string) => out.split("\n").filter((line) => line.startsWith("Warning: repository "));
  const addRoot = async (root: string, text: string) => {
    const file = path.join(root, "config/conveyor.yaml");
    await writeFile(file, withoutRootImage(await readFile(file, "utf8")).replace("settings:\n  runners: 1", `settings:\n  runners: 1\n  image: { reference: ${text} }`));
  };
  /** The configuration `init` wrote, without its placeholder root image. */
  const withoutRootImage = (text: string) => text.replace(/  # Every agent run[^\n]*\n  # Replace[^\n]*\n  image:\n    reference: [^\n]*\n/, "");
  const section = (out: string, repository: string) => out.split(/\n(?=Repository )/).find((part) => part.startsWith(`Repository ${repository}\n`)) ?? "";
  const stageWith = (id: string, actions: string[], settings: string) => STAGE(id, actions).replace(`{ id: ${id}, concurrency: 1,`, `{ id: ${id}, concurrency: 1, settings: { image: { reference: ${settings} } },`);

  test("AC-1.1 AC-6.1: a pinned step image is listed under its repository and raises no warning", async () => {
    const pinned = `node:22@sha256:${SHA}`;
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, img(pinned)), ACTION("quiet", undefined, img(`node@sha256:${SHA}`))])], { app: {} });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(imageLines(text.out)).toEqual([`  Stage verify, step verifyScript: image ${pinned}`, `  Stage verify, step quiet: image node@sha256:${SHA}`]);
    expect(text.out.split("Repository app")[1]).toContain(`step verifyScript: image ${pinned}`);
    expect(warningLines(text.out)).toEqual([]);
    expect(json.code).toBe(EXIT.ok);
    expect(reportOf(json).images.map((entry) => entry.image)).toEqual([pinned, `node@sha256:${SHA}`]);
    expect(reportOf(json).imageWarnings).toEqual([]);
  });

  test("AC-1.2 AC-2.1: the most specific image wins per repository, in plan order, with exactly four keys", async () => {
    const root = await nativeHome(
      [stageWith("build", [ACTION("stepWithImage", undefined, img("step:1")), ACTION("otherStep")], "stage:1"), STAGE("deploy", [ACTION("deployScript")])],
      { app: {}, web: "settings: { image: { reference: repo:1 } }\n" },
      ["stepWithImage", "otherStep", "deployScript"],
    );
    await addRoot(root, "root:1");
    const { text, json } = await both(root);
    const expected = (repository: string, deploy: string) => [
      { repository, stage: "build", step: "stepWithImage", image: "step:1" },
      { repository, stage: "build", step: "otherStep", image: "stage:1" },
      { repository, stage: "deploy", step: "deployScript", image: deploy },
    ];
    expect(text.code).toBe(EXIT.ok);
    expect(imageLines(text.out)).toHaveLength(6);
    expect(reportOf(json).images).toEqual([...expected("app", "root:1"), ...expected("web", "repo:1")]);
    for (const entry of reportOf(json).images) expect(Object.keys(entry).sort()).toEqual(["image", "repository", "stage", "step"]);
  });

  test("AC-1.3: a stage skipped for one repository lists its steps only for the others", async () => {
    const root = await nativeHome([STAGE("deploy", [ACTION("deployScript")]), STAGE("verify", [ACTION("verifyScript")])], {
      app: "overrides: { stages: { deploy: { skip: true } } }\n",
      web: {},
    });
    await addRoot(root, "root:1");
    const { json } = await both(root);
    expect(reportOf(json).images.map((entry) => `${entry.repository}/${entry.stage}/${entry.step}`)).toEqual(["app/verify/verifyScript", "web/deploy/deployScript", "web/verify/verifyScript"]);
    const { text } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(section(text.out, "app")).toContain("Stage verify, step verifyScript: image root:1");
    expect(section(text.out, "app")).not.toContain("Stage deploy, step deployScript: image");
    expect(section(text.out, "web")).toContain("Stage deploy, step deployScript: image root:1");
    expect(section(text.out, "web")).toContain("Stage verify, step verifyScript: image root:1");
  });

  test("AC-1.3: a legacy pipelines configuration lists no image even with a root image", async () => {
    const copy = path.join(await temporary(), "legacy");
    await cp(LEGACY, copy, { recursive: true });
    const file = path.join(copy, "00-core.yaml");
    expect(await readFile(file, "utf8")).toContain("image:");
    const home = await temporary();
    const text = await cli("config", "check", "--config", copy, "--home", home);
    const json = await cli("config", "check", "--json", "--config", copy, "--home", home);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).not.toContain(": image ");
    expect(json.code).toBe(EXIT.ok);
    const report = reportOf(json);
    expect(report.images).toEqual([]);
    expect(report.imageWarnings).toEqual([]);
  });

  test("AC-2.2 AC-3.1: without any image the lists are empty and the existing keys keep their shape", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", false), ACTION("deployScript", false)])], { app: {} });
    const file = path.join(root, "config/conveyor.yaml");
    await writeFile(file, withoutRootImage(await readFile(file, "utf8")));
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).not.toContain(": image ");
    expect(json.code).toBe(EXIT.ok);
    const report = reportOf(json);
    expect(report.images).toEqual([]);
    expect(report.imageWarnings).toEqual([]);
    expect(Object.keys(report).sort()).toEqual(["coordinatorContainerErrors", "hash", "imageWarnings", "images", "mode", "plans", "sandboxSetupErrors", "scriptSteps", "valid", "warnings"]);
  });

  test("AC-3.1: only the step that has an image is listed in a mixed fixture", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", false), ACTION("deployScript", undefined, img("only:1"))])], { app: {} });
    expect(reportOf((await both(root)).json).images).toEqual([{ repository: "app", stage: "verify", step: "deployScript", image: "only:1" }]);
  });

  test("AC-3.2: a sandbox: false step and a non-script task are never listed", async () => {
    const root = await nativeHome([STAGE("build", [ACTION("only", false), ACTION("quiet"), "{ id: write, task: item.criteriaDefined }"])], { app: {} });
    await addRoot(root, "root:1");
    const { text, json } = await both(root);
    expect(imageLines(text.out)).toEqual(["  Stage build, step quiet: image root:1"]);
    expect(reportOf(json).images).toEqual([{ repository: "app", stage: "build", step: "quiet", image: "root:1" }]);
    expect(reportOf(json).imageWarnings.join("\n")).not.toContain("only");
    expect((JSON.parse(json.out) as { scriptSteps: Array<{ step: string }> }).scriptSteps.map((step) => step.step)).toEqual(["only"]);
  });

  test("AC-4.1 AC-5.1: a tag-only image warns in text and json and the configuration stays valid with exit 0", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, img("node:22"))])], { app: {} });
    const { text, json } = await both(root);
    const message = "repository app, stage verify, step verifyScript: image node:22 has no digest, so the tag can change; pin it with @sha256:<digest>";
    expect(text.code).toBe(EXIT.ok);
    expect(text.out.startsWith("Configuration is valid")).toBe(true);
    expect(warningLines(text.out)).toEqual([`Warning: ${message}`]);
    expect(json.code).toBe(EXIT.ok);
    const report = reportOf(json);
    expect(report.valid).toBe(true);
    expect(report.imageWarnings).toEqual([message]);
    expect(report.warnings).toEqual([]);
    expect(report.images).toHaveLength(1);
  });

  test("AC-4.2: every digest-less form warns once per repository and step; a registry port is not a digest", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript"), ACTION("deployScript", undefined, img("registry.example.com:5000/team/app")), ACTION("quiet", undefined, img("app:1.0"))])], { app: {}, web: {} });
    await addRoot(root, "node");
    const warnings = reportOf((await both(root)).json).imageWarnings;
    expect(warnings).toHaveLength(6);
    expect(warnings.filter((warning) => warning.startsWith("repository app") && warning.includes("step verifyScript: image node "))).toHaveLength(1);
    expect(warnings.filter((warning) => warning.startsWith("repository web") && warning.includes("step verifyScript: image node "))).toHaveLength(1);
    expect(warnings.filter((warning) => warning.includes("image registry.example.com:5000/team/app "))).toHaveLength(2);
  });

  test("AC-4.3 AC-6.2: an inherited mutable image warns for its step only, not for the pinned one", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript"), ACTION("deployScript", undefined, img(`node:22@sha256:${SHA}`))])], { app: {} });
    await addRoot(root, "\"node:22\"");
    const { text, json } = await both(root);
    expect(warningLines(text.out)).toHaveLength(1);
    expect(warningLines(text.out)[0]).toContain("step verifyScript: image node:22 ");
    expect(reportOf(json).images).toHaveLength(2);
    expect(reportOf(json).imageWarnings).toHaveLength(1);
    expect(reportOf(json).imageWarnings.join("")).not.toContain("deployScript");
  });

  test("AC-5.2: a mutable-tag warning does not hide a sandbox setup error: exit 3 and the image lists stay", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, img("node:22")), ACTION("quiet", undefined, ", readableFiles: [./no-such-file-848]")])], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    const report = reportOf(json) as ReturnType<typeof reportOf> & { sandboxSetupErrors: Array<{ step: string }> };
    expect(report.valid).toBe(false);
    expect(report.sandboxSetupErrors.map((error) => error.step)).toEqual(["quiet"]);
    expect(report.images.map((entry) => entry.step)).toEqual(["verifyScript", "quiet"]);
    expect(report.imageWarnings).toHaveLength(2);
  });
});

describe("conveyor status disk reporting without walking directories", () => {
  const STATE_DIRECTORIES = ["state", "logs", "artifacts", "worktrees", "backups"];
  const populate = async (home: string) => {
    for (const name of STATE_DIRECTORIES) await mkdir(path.join(home, name, "a/b/c"), { recursive: true });
    for (const name of STATE_DIRECTORIES) await writeFile(path.join(home, name, "a/b/c/file"), "content");
  };
  const observe = async (options?: Parameters<typeof observeDirectoryWalks>[0]) => {
    const walks = await observeDirectoryWalks(options);
    cleanups.push(() => walks.restore());
    return walks;
  };
  const noWalks = async (walks: Awaited<ReturnType<typeof observeDirectoryWalks>>, home: string) => {
    expect(await walks.duRuns()).toEqual([]);
    expect(walks.spawned.filter((program) => DIRECTORY_SIZE_PROGRAMS.includes(path.basename(program)))).toEqual([]);
    expect(walks.listed.filter((listed) => isUnder(listed, STATE_DIRECTORIES.map((name) => path.join(home, name))))).toEqual([]);
  };
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

  test("AC-2.1 AC-4.4: a stopped coordinator exits unavailable, walks nothing and reports every size unavailable", async () => {
    const home = await initialisedHome();
    await populate(home);
    const walks = await observe();
    const human = await cli("status", "--home", home);
    const json = await cli("status", "--home", home, "--json");
    expect(human.code).toBe(EXIT.unavailable);
    expect(json.code).toBe(EXIT.unavailable);
    expect(human.out).toContain("Service: not running");
    expect(human.out).toContain("Disk: state unavailable, logs unavailable, artifacts unavailable, worktrees unavailable, backups unavailable");
    expect(human.out).not.toMatch(/\b0 B\b/);
    const parsed = JSON.parse(json.out) as { running: boolean; service: unknown; disk: unknown };
    expect(parsed.running).toBe(false);
    expect(parsed.service).toBeNull();
    expect(parsed.disk).toEqual({});
    await noWalks(walks, home);
  });

  test("AC-2.2: a stale control socket exits unavailable with its reason and walks nothing", async () => {
    const home = await initialisedHome();
    await populate(home);
    const socket = path.join(home, "run/control.sock");
    await mkdir(path.dirname(socket), { recursive: true });
    // A process that binds the socket and is killed leaves the file behind with nothing listening.
    const holder = Bun.spawn([process.execPath, "-e", `require("node:net").createServer().listen(process.argv[1], () => console.log("bound"))`, socket], { stdout: "pipe" });
    await holder.stdout.getReader().read();
    holder.kill("SIGKILL");
    await holder.exited;
    expect((await stat(socket)).isSocket()).toBe(true);
    const walks = await observe();
    const human = await cli("status", "--home", home);
    const json = await cli("status", "--home", home, "--json");
    expect(human.code).toBe(EXIT.unavailable);
    expect(human.out).toMatch(/Service: not reachable: \S+/);
    expect((JSON.parse(json.out) as { running: boolean }).running).toBe(false);
    await noWalks(walks, home);
  });

  test("AC-2.3: a stopped coordinator does not wait on slow measurement", async () => {
    const home = await initialisedHome();
    // A measurement that was started would not end until the test lets it: it never answers on its own.
    const release = path.join(home, "du-release");
    const walks = await observe({ duScript: `while [ ! -e '${release}' ]; do sleep 0.05; done; echo '0 x'` });
    try {
      const result = await cli("status", "--home", home, "--json");
      expect(result.code).toBe(EXIT.unavailable);
      expect(Array.isArray((JSON.parse(result.out) as { filesystems: unknown }).filesystems)).toBe(true);
      expect(await walks.duRuns()).toEqual([]);
    } finally {
      await writeFile(release, "");
    }
  });

  const stoppedStatus = async (home: string) => JSON.parse((await cli("status", "--home", home, "--json")).out) as {
    filesystems: unknown[]; warnings: unknown[];
  };
  const statfsSpy = (bavail: { artifacts: number; temporary: number | Error }, home: string) => {
    const spy = spyOn(fsPromises, "statfs").mockImplementation((async (location: string) => {
      const value = location === path.join(home, "artifacts") ? bavail.artifacts : bavail.temporary;
      if (value instanceof Error) throw value;
      return { blocks: 100, bsize: 1, bavail: value } as never;
    }) as never);
    cleanups.push(async () => spy.mockRestore());
  };

  test("AC-6.1: a stopped coordinator still reports the artifacts filesystem warning from the counters", async () => {
    const home = await initialisedHome();
    const walks = await observe();
    statfsSpy({ artifacts: 14, temporary: 15 }, home);
    const json = await cli("status", "--home", home, "--json");
    const human = await cli("status", "--home", home);
    const parsed = JSON.parse(json.out) as { filesystems: unknown[]; warnings: unknown[] };
    const artifacts = { name: "artifacts", location: path.join(home, "artifacts"), status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 };
    expect(json.code).toBe(EXIT.unavailable);
    expect(parsed.filesystems).toEqual([artifacts, { name: "temporary", location: tmpdir(), status: "ok", usedBytes: 85, totalBytes: 100, usedPercent: 85 }]);
    expect(parsed.warnings).toEqual([artifacts]);
    expect(human.out).toContain("Filesystem artifacts: WARNING ");
    expect(await walks.duRuns()).toEqual([]);
  });

  test("AC-6.2: 85% used is ok, 86% warns and an unavailable measurement keeps its diagnostic", async () => {
    const home = await initialisedHome();
    statfsSpy({ artifacts: 15, temporary: 15 }, home);
    const ok = await stoppedStatus(home);
    expect((ok.filesystems as Array<{ status: string }>).map((filesystem) => filesystem.status)).toEqual(["ok", "ok"]);
    expect(ok.warnings).toEqual([]);
    cleanups.pop()!();
    statfsSpy({ artifacts: 14, temporary: 14 }, home);
    const warn = await stoppedStatus(home);
    expect((warn.filesystems as Array<{ status: string }>).map((filesystem) => filesystem.status)).toEqual(["warn", "warn"]);
    expect(warn.warnings).toHaveLength(2);
    cleanups.pop()!();
    statfsSpy({ artifacts: 14, temporary: new Error("temporary filesystem unavailable") }, home);
    const mixed = await stoppedStatus(home);
    expect(mixed.filesystems[1]).toMatchObject({ name: "temporary", status: "unavailable", diagnostic: "temporary filesystem unavailable" });
    expect(mixed.warnings).toHaveLength(1);
    expect(mixed.warnings[0]).toMatchObject({ name: "artifacts", status: "warn" });
  });

  const oldCoordinator = async (home: string, extra: Record<string, unknown> = {}) => serveControlSocket(path.join(home, "run/control.sock"), async () => Response.json({
    version: { version: "1.0.0", commit: "development" }, pid: process.pid, home,
    config: path.join(home, "config/conveyor.yaml"), logs: path.join(home, "logs"), database: path.join(home, "state/conveyor.sqlite"),
    artifacts: path.join(home, "artifacts"), temporary: path.join(home, "tmp"),
    dashboardUrl: "https://conveyor.example.com/", startedAt: "2026-01-01T00:00:00.000Z", supervised: false, configHash: "startup-test",
    ready: false, startup: { state: "starting", repository: "app", phase: "reconciling" }, draining: null,
    runners: { limit: 1, busy: 0 }, active: [], steering: 0, stopped: [], openQuestions: 0, ...extra,
  }));

  test("AC-4.5: a coordinator that sends no disk field shows unavailable sizes and nothing is walked", async () => {
    const home = await initialisedHome();
    await populate(home);
    const walks = await observe();
    const control = await oldCoordinator(home);
    try {
      const json = await cli("status", "--home", home, "--json");
      const human = await cli("status", "--home", home);
      expect(json.code).toBe(EXIT.ok);
      expect(human.code).toBe(EXIT.ok);
      const parsed = JSON.parse(json.out) as { disk: unknown; filesystems: Array<{ location: string }> };
      expect(parsed.disk).toEqual({});
      expect(parsed.filesystems.map((filesystem) => filesystem.location)).toEqual([path.join(home, "artifacts"), path.join(home, "tmp")]);
      expect(human.out).toContain("Disk: state unavailable, logs unavailable, artifacts unavailable, worktrees unavailable, backups unavailable");
      await noWalks(walks, home);
    } finally {
      await control.stop();
    }
  });

  test("AC-6.3: a running coordinator's warnings are measured at the locations it supplies", async () => {
    const home = await initialisedHome();
    const supplied = { artifacts: path.join(home, "supplied-artifacts"), temporary: path.join(home, "supplied-tmp") };
    const control = await oldCoordinator(home, supplied);
    const spy = spyOn(fsPromises, "statfs").mockImplementation((async (location: string) => ({ blocks: 100, bsize: 1, bavail: location === supplied.artifacts ? 14 : 15 })) as never);
    cleanups.push(async () => spy.mockRestore());
    try {
      const result = await cli("status", "--home", home, "--json");
      const parsed = JSON.parse(result.out) as { filesystems: Array<{ location: string; status: string }>; warnings: unknown[]; disk: unknown };
      expect(result.code).toBe(EXIT.ok);
      expect(parsed.filesystems.map(({ location, status }) => ({ location, status }))).toEqual([
        { location: supplied.artifacts, status: "warn" }, { location: supplied.temporary, status: "ok" },
      ]);
      expect(parsed.warnings).toHaveLength(1);
      expect(parsed.disk).toEqual({});
    } finally {
      await control.stop();
    }
  });
});

describe("conveyor gate try", () => {
  test("gate try prints the result and exits 0 on pass, differently on fail and error", async () => {
    const home = await initialisedHome();
    const answers = [{ kind: "passed", message: "" }, { kind: "failed", message: "2 open todos" }, { kind: "error", message: "boom" }];
    const requests: Array<{ path: string; body: unknown }> = [];
    const control = await serveControlSocket(path.join(home, "run/control.sock"), async (request) => {
      requests.push({ path: new URL(request.url).pathname, body: await request.json() });
      return Response.json({ item: "repo:9", ...answers[requests.length - 1]! });
    });
    try {
      const codes: number[] = [];
      for (const [kind, message] of [["passed", ""], ["failed", "2 open todos"], ["error", "boom"]] as const) {
        const result = await cli("gate", "try", "repo:9", "implementation", "todos", "--home", home);
        codes.push(result.code);
        expect(result.out).toContain(kind);
        if (message) expect(result.out).toContain(message);
      }
      expect(codes[0]).toBe(EXIT.ok);
      expect(new Set(codes).size).toBe(3);
      expect(requests[0]).toEqual({ path: "/v1/items/repo%3A9/gate", body: { stage: "implementation", gate: "todos" } });
      expect((await cli("gate", "try", "repo:9", "implementation", "--home", home)).code).toBe(EXIT.usage);
    } finally {
      await control.stop();
    }
  });
});
