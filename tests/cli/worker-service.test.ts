import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EXIT, type ExitCode } from "../../src/cli/args";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";

const original = { ...systemd };
const directories: string[] = [];
let calls: string[][] = [];

beforeEach(() => {
  calls = [];
  systemd.systemctl = async (args) => { calls.push(["systemctl", ...args]); return { code: 0, stdout: "", stderr: "" }; };
  systemd.enableLinger = async (account) => { calls.push(["enable-linger", account]); return { code: 0, stdout: "", stderr: "" }; };
  systemd.isRoot = () => true;
});

afterEach(async () => {
  Object.assign(systemd, original);
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** A machine whose account `pi` joined a coordinator and has a release installed. */
async function machine() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-worker-service-"));
  directories.push(root);
  const accountHome = path.join(root, "users/pi");
  const home = path.join(accountHome, ".conveyor");
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, "worker.json"), "{}");
  const prefix = path.join(accountHome, ".local/share/conveyor");
  await mkdir(prefix, { recursive: true });
  const units = path.join(root, "systemd");
  await mkdir(units);
  systemd.unitDirectory = units;
  systemd.prefix = async () => prefix;
  const uid = process.getuid!();
  systemd.account = async (name) => (name === "pi" ? { name, uid, gid: uid, group: "pi", home: accountHome } : name === "root" ? { name, uid: 0, gid: 0, group: "root", home: "/root" } : null);
  return { accountHome, home, prefix, units, uid };
}

async function installSplit(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["worker", "install", ...argv], { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function podmanAt(directory: string, mode: number | "dir") {
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "podman");
  if (mode === "dir") { await mkdir(file); return; }
  await writeFile(file, "#!/bin/sh\n");
  await chmod(file, mode);
}

async function install(...argv: string[]) {
  const out: string[] = [];
  const code = await runCli(["worker", "install", ...argv], { out: (text) => out.push(text), err: (text) => out.push(text), environment: {}, interactive: false });
  return { code, text: out.join("\n") };
}

describe("conveyor worker install podman warning", () => {
  const originalPath = process.env.PATH;
  afterEach(() => { process.env.PATH = originalPath; });
  const warning = /warning:.*podman.*--path/;
  const asRoot = process.getuid!() === 0;

  async function withInvoker() {
    const m = await machine();
    const root = path.dirname(m.units);
    await podmanAt(path.join(root, "invoker-bin"), 0o755);
    process.env.PATH = path.join(root, "invoker-bin");
    return { root, service: path.join(root, "service-bin") };
  }

  test("warns on stderr naming the directory to add", async () => {
    const { root, service } = await withInvoker();
    await mkdir(service);
    const result = await installSplit("--account", "pi", "--path", `${service}:/nonexistent-dir`);
    expect(result.code).toBe(EXIT.ok);
    expect(result.err).toMatch(warning);
    expect(result.err).toContain(path.join(root, "invoker-bin"));
    expect(result.out).not.toMatch(/podman/i);
  });

  test("a directory named podman is not Podman", async () => {
    const { service } = await withInvoker();
    await podmanAt(service, "dir");
    const result = await installSplit("--account", "pi", "--path", service);
    expect(result.code).toBe(EXIT.ok);
    expect(result.err).toMatch(warning);
  });

  test("keeps stdout JSON with --json", async () => {
    const { service } = await withInvoker();
    await mkdir(service);
    const result = await installSplit("--account", "pi", "--json", "--path", service);
    expect(result.err).toMatch(warning);
    expect(JSON.parse(result.out)).toMatchObject({ path: service });
    expect(result.out).not.toMatch(/podman/i);
  });

  test("a podman without execute permission counts as missing, and the unit still installs", async () => {
    const { service } = await withInvoker();
    await podmanAt(service, 0o644);
    const result = await installSplit("--account", "pi", "--path", service);
    expect(result.code).toBe(EXIT.ok);
    expect(result.err).toMatch(warning);
    expect(await readFile(path.join(systemd.unitDirectory, "conveyor-worker.service"), "utf8")).toContain(`Environment=PATH=${service}`);
    expect(calls).toContainEqual(["systemctl", "restart", "conveyor-worker.service"]);
  });

  test.skipIf(asRoot)("the owner's own permission decides, not any execute bit", async () => {
    const { service } = await withInvoker();
    await podmanAt(service, 0o011);
    const result = await installSplit("--account", "pi", "--path", service);
    expect(result.code).toBe(EXIT.ok);
    expect(result.err).toMatch(warning);
  });

  test("a missing podman does not block the installation", async () => {
    const { service } = await withInvoker();
    await mkdir(service);
    const result = await installSplit("--account", "pi", "--slots", "2", "--path", service);
    expect(result.code).toBe(EXIT.ok);
    expect(await readFile(path.join(systemd.unitDirectory, "conveyor-worker.service"), "utf8")).toContain(`Environment=PATH=${service}`);
    expect(calls).toEqual([["enable-linger", "pi"], ["systemctl", "daemon-reload"], ["systemctl", "enable", "conveyor-worker.service"], ["systemctl", "restart", "conveyor-worker.service"]]);
    expect(result.out).toContain("Installed, enabled and started");
  });

  test("no warning when the supplied path has an executable podman", async () => {
    const { service } = await withInvoker();
    await podmanAt(service, 0o755);
    const result = await installSplit("--account", "pi", "--path", `${service}:/nonexistent-dir`);
    expect(result.code).toBe(EXIT.ok);
    expect(result.err).not.toMatch(/podman/i);
    expect(result.out).toContain("Installed");
  });

  test("the invoking PATH does not matter", async () => {
    const { service } = await withInvoker();
    process.env.PATH = "/nonexistent-dir";
    await podmanAt(service, 0o755);
    expect((await installSplit("--account", "pi", "--path", service)).err).not.toMatch(/podman/i);
  });

  test("a non-executable podman earlier does not hide an executable one later", async () => {
    const { root } = await withInvoker();
    await podmanAt(path.join(root, "first"), 0o644);
    await podmanAt(path.join(root, "second"), 0o755);
    const result = await installSplit("--account", "pi", "--path", `${path.join(root, "first")}:${path.join(root, "second")}`);
    expect(result.err).not.toMatch(/podman/i);
  });

  test("an owner-only executable podman is enough for its owner", async () => {
    const { service } = await withInvoker();
    await podmanAt(service, 0o700);
    expect((await installSplit("--account", "pi", "--path", service)).err).not.toMatch(/podman/i);
  });
});

describe("conveyor worker install", () => {
  test("writes a unit for the account, keeps its services running without a login, and starts it", async () => {
    const m = await machine();
    expect(await install("--account", "pi", "--slots", "2", "--path", "/usr/bin:/opt/bin")).toMatchObject({ code: EXIT.ok, text: expect.stringContaining("2 jobs at once") });
    const unit = path.join(m.units, "conveyor-worker.service");
    const lines = (await readFile(unit, "utf8")).split("\n");
    for (const line of [
      "User=pi", "Group=pi", `Environment=HOME=${m.accountHome}`, "Environment=PATH=/usr/bin:/opt/bin", `Environment=XDG_RUNTIME_DIR=/run/user/${m.uid}`,
      `After=network-online.target user@${m.uid}.service`, `ExecStart=${m.prefix}/current/conveyor worker --home ${m.home} --slots 2`,
      "Restart=always", "RestartPreventExitStatus=5 3", "WantedBy=multi-user.target",
    ]) expect(lines).toContain(line);
    expect((await stat(unit)).mode & 0o777).toBe(0o644);
    expect(calls).toEqual([["enable-linger", "pi"], ["systemctl", "daemon-reload"], ["systemctl", "enable", "conveyor-worker.service"], ["systemctl", "restart", "conveyor-worker.service"]]);
  });

  /** What is wrong, the options, and what the refusal says. */
  const refused: [string, (m: Awaited<ReturnType<typeof machine>>) => unknown, string[], ExitCode, string][] = [
    ["without root", () => { systemd.isRoot = () => false; }, ["--account", "pi"], EXIT.failure, "run it with sudo"],
    ["for root itself", () => undefined, ["--account", "root"], EXIT.usage, "must not run as root"],
    ["for an unknown account", () => undefined, ["--account", "nobody-here"], EXIT.usage, "no account named nobody-here"],
    ["for a machine that has not joined", (m) => rm(path.join(m.home, "worker.json")), ["--account", "pi"], EXIT.failure, "conveyor worker join as pi"],
    ["from a checkout", () => { systemd.prefix = async () => null; }, ["--account", "pi"], EXIT.usage, "not from a checkout"],
    ["with a wrong number of slots", () => undefined, ["--account", "pi", "--slots", "0"], EXIT.usage, "--slots must be"],
    ["when the account owns neither its home nor the release", (m) => { systemd.account = async (name) => ({ name, uid: m.uid + 1, gid: m.uid + 1, group: name, home: m.accountHome }); }, ["--account", "pi"], EXIT.failure, "sudo chown -R pi:"],
    ["when lingering cannot be enabled", () => { systemd.enableLinger = async () => ({ code: 1, stdout: "", stderr: "no logind" }); }, ["--account", "pi"], EXIT.failure, "no logind"],
  ];
  for (const [when, prepare, argv, code, reason] of refused) {
    test(`is refused ${when}, and nothing is installed`, async () => {
      const m = await machine();
      await prepare(m);
      const result = await install(...argv);
      expect(result.text).toContain(reason);
      expect(result.code).toBe(code);
      expect(await readdir(m.units)).toEqual([]);
      expect(calls.filter(([command]) => command === "systemctl")).toEqual([]);
    });
  }

  describe("beside a coordinator", () => {
    /** The unit `conveyor service install` wrote, whose account is `user` (a name or a uid). */
    const coordinator = (m: Awaited<ReturnType<typeof machine>>, user: string | null) =>
      writeFile(path.join(m.units, "conveyor.service"), ["[Service]", ...(user ? [`User=${user}`] : []), "Environment=CONVEYOR_HOME=/srv/conveyor", ""].join("\n"));
    const refusal = (text: string) => { expect(text).toContain("pi is the account the Conveyor coordinator runs as"); expect(text).toContain("separate account"); };
    const nothingInstalled = async (m: Awaited<ReturnType<typeof machine>>) => {
      expect(await readdir(m.units)).toEqual(["conveyor.service"]);
      expect(calls).toEqual([]);
    };

    test("refuses the account the coordinator runs as, naming it", async () => {
      const m = await machine();
      await coordinator(m, "pi");
      const result = await install("--account", "pi");
      expect(result.code).toBe(EXIT.usage);
      refusal(result.text);
      await nothingInstalled(m);
    });

    test("refuses the sudo user when no account is passed", async () => {
      const m = await machine();
      await coordinator(m, "pi");
      const before = process.env.SUDO_USER;
      process.env.SUDO_USER = "pi";
      try {
        const result = await install();
        expect(result.code).toBe(EXIT.usage);
        refusal(result.text);
        await nothingInstalled(m);
      } finally {
        if (before === undefined) delete process.env.SUDO_USER; else process.env.SUDO_USER = before;
      }
    });

    test("installs a separate account", async () => {
      const m = await machine();
      await coordinator(m, "conveyor-svc");
      const account = systemd.account;
      systemd.account = async (name) => (name === "conveyor-svc" ? { name, uid: m.uid + 1, gid: m.uid + 1, group: name, home: "/srv/conveyor-svc" } : account(name));
      expect((await install("--account", "pi", "--slots", "2")).code).toBe(EXIT.ok);
      expect(await readFile(path.join(m.units, "conveyor-worker.service"), "utf8")).toContain("User=pi");
      expect(calls).toContainEqual(["systemctl", "restart", "conveyor-worker.service"]);
    });

    test("recognises the coordinator's account by its uid, and does not refuse a unit without a User= line", async () => {
      const m = await machine();
      await coordinator(m, String(m.uid));
      const account = systemd.account;
      systemd.account = async (name) => account(name === String(m.uid) ? "pi" : name);
      const result = await install("--account", "pi");
      expect(result.code).toBe(EXIT.usage);
      refusal(result.text);
      await nothingInstalled(m);
      await coordinator(m, null);
      expect((await install("--account", "pi")).code).toBe(EXIT.ok);
    });
  });
});
