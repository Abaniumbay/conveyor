import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";

import { startEgressProxy, type EgressProxy } from "../../src/isolation/egress-proxy";
import { sandboxCommand } from "../../src/isolation/sandbox";
import { scriptFilesystemCommand, scriptFilesystemPlan, type ScriptFilesystemOptions } from "../../src/isolation/script-filesystem";
import { bwrapUnavailableReason } from "../support/bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED script filesystem tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
setDefaultTimeout(30_000);

const roots: string[] = [];
let proxy: EgressProxy;
let proxyDirectory: string;

beforeAll(async () => {
  if (unavailable) return;
  proxyDirectory = await shortTemporaryDirectory("conveyor-sfs-proxy-", { socketPath: "d.sock", visibleInSandbox: true });
  proxy = await startEgressProxy({
    socketPath: path.join(proxyDirectory, "d.sock"),
    allowedHosts: ["registry.example.com"],
    resolve: async () => [],
    dial: () => net.connect(1, "127.0.0.1"),
  });
});
afterAll(async () => {
  if (unavailable) return;
  await proxy.close();
  await rm(proxyDirectory, { recursive: true, force: true });
});
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await shortTemporaryDirectory("conveyor-sfs-", { visibleInSandbox: true });
  roots.push(root);
  const f = {
    root,
    workspace: path.join(root, "workspace"),
    repo: path.join(root, "repo"),
    artifacts: path.join(root, "artifacts"),
    home: path.join(root, "artifacts", "home"),
    scratch: path.join(root, "artifacts", "scratch"),
    config: path.join(root, "config"),
    serviceHome: path.join(root, "service-home"),
    extraRoot: path.join(root, "extra-root"),
    toolchain: path.join(root, "toolchain"),
    interp: path.join(root, "interp"),
    script: path.join(root, "config", "scripts", "job.sh"),
  };
  for (const directory of [
    f.workspace, f.repo, f.home, f.scratch, f.extraRoot, f.interp,
    path.join(f.config, "scripts"), path.join(f.config, "assets"), path.join(f.config, "env"),
    path.join(f.toolchain, "bin"), path.join(f.toolchain, "lib"),
    path.join(f.serviceHome, "data"), path.join(f.serviceHome, "secrets"), path.join(f.serviceHome, "logs"),
  ]) await mkdir(directory, { recursive: true });
  const files: Record<string, string> = {
    [path.join(f.workspace, "marker.txt")]: "ws",
    [path.join(f.repo, "marker.txt")]: "repo",
    [path.join(f.repo, "repo-marker.txt")]: "repo-only",
    [path.join(f.repo, "ordinary.txt")]: "ordinary",
    [path.join(f.repo, "conveyor.local.secret")]: "TOP-SECRET-TEXT",
    [path.join(f.config, "conveyor.yaml")]: "secret-config",
    [path.join(f.config, "scripts", "job.sh")]: "echo job-ran\n",
    [path.join(f.config, "scripts", "secret-helper.sh")]: "echo helper\n",
    [path.join(f.config, "assets", "data.json")]: '{"a":1}',
    [path.join(f.config, "assets", "other.json")]: '{"b":2}',
    [path.join(f.config, "env", "token.txt")]: "token",
    [path.join(f.toolchain, "bin", "tool.sh")]: "echo tool-ran\n",
    [path.join(f.toolchain, "lib", "data.txt")]: "d",
    [path.join(f.serviceHome, "data", "conveyor.db")]: "db",
    [path.join(f.serviceHome, "secrets", "token")]: "service-token",
    [path.join(f.serviceHome, "logs", "service.log")]: "log",
  };
  for (const [file, content] of Object.entries(files)) await writeFile(file, content);
  return f;
}

type Files = Awaited<ReturnType<typeof fixture>>;

const protectedFor = (f: Files) => [
  path.join(f.serviceHome, "data"), path.join(f.serviceHome, "secrets"), path.join(f.serviceHome, "logs"), path.join(f.config, "conveyor.yaml"),
];

function options(f: Files, overrides: Partial<ScriptFilesystemOptions> = {}): ScriptFilesystemOptions {
  return {
    interpreter: ["/bin/sh"],
    script: f.script,
    env: { PATH: process.env.PATH ?? "", HOME: f.home, TMPDIR: f.scratch },
    workspace: f.workspace,
    artifacts: f.artifacts,
    home: f.home,
    scratch: f.scratch,
    protectedLocations: protectedFor(f),
    ...overrides,
  };
}

type Mode = "filesystem" | "egress";

/** Writes `body` as the script and runs it in a real sandbox, directly or through the egress wrapper. */
async function run(f: Files, body: string, overrides: Partial<ScriptFilesystemOptions> = {}, mode: Mode = "filesystem") {
  const settings = options(f, overrides);
  if (settings.script === f.script) await writeFile(f.script, body);
  else if (!existsSync(settings.script)) await writeFile(settings.script, body);
  let launch;
  if (mode === "filesystem") launch = scriptFilesystemCommand(settings);
  else {
    const plan = scriptFilesystemPlan(settings);
    launch = sandboxCommand({ argv: plan.argv, env: settings.env, dataProxySocket: proxy.socketPath, filesystem: plan });
  }
  const child = Bun.spawn(launch.argv, { env: launch.env, cwd: f.root, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

const real = (value: string) => realpathSync(value);

describeSandbox("script filesystem: working folder", () => {
  test("AC-1.1 the active workspace is the working directory", async () => {
    const f = await fixture();
    const result = await run(f, "pwd -P; cat marker.txt");
    expect(result.code).toBe(0);
    expect(result.out.split("\n").slice(0, 2)).toEqual([real(f.workspace), "ws"]);
  });

  test("AC-1.2 the workspace wins over a supplied repository folder", async () => {
    const f = await fixture();
    const result = await run(f, `pwd -P; test -e ${f.repo}/repo-marker.txt && echo repo-visible || echo repo-hidden`, { repository: f.repo });
    expect(result.out.split("\n").slice(0, 2)).toEqual([real(f.workspace), "repo-hidden"]);
  });

  test("AC-1.3 the egress launch has the same working directory", async () => {
    const f = await fixture();
    const result = await run(f, "pwd -P; cat marker.txt", {}, "egress");
    expect(result.code).toBe(0);
    expect(result.out.split("\n").slice(0, 2)).toEqual([real(f.workspace), "ws"]);
  });

  test("AC-2.1 the repository folder is the working directory without a workspace", async () => {
    const f = await fixture();
    const result = await run(f, "pwd -P; cat marker.txt", { workspace: "", repository: f.repo });
    expect(result.code).toBe(0);
    expect(result.out.split("\n").slice(0, 2)).toEqual([real(f.repo), "repo"]);
  });

  test("AC-2.2 a symlinked repository folder is mounted by its canonical path", async () => {
    const f = await fixture();
    const link = path.join(f.root, "repo-link");
    await symlink(f.repo, link);
    const result = await run(f, "pwd -P; cat marker.txt", { workspace: "", repository: link });
    expect(result.code).toBe(0);
    expect(result.out.split("\n").slice(0, 2)).toEqual([real(f.repo), "repo"]);
  });
});

describe("script filesystem: setup failures", () => {
  test("AC-2.3 a missing working folder fails before bwrap starts", async () => {
    const f = await fixture();
    expect(() => scriptFilesystemPlan(options(f, { workspace: "" }))).toThrow("requires a workspace or repository folder");
    const missing = path.join(f.root, "no-such-repo");
    expect(() => scriptFilesystemCommand(options(f, { workspace: "", repository: missing }))).toThrow(`script working folder does not exist: ${missing}`);
  });

  test("AC-8.3 a missing, file or run-overlapping toolchain directory fails setup", async () => {
    const f = await fixture();
    const missing = path.join(f.root, "no-toolchain");
    const asFile = path.join(f.toolchain, "bin", "tool.sh");
    for (const declared of [missing, asFile, f.root]) {
      expect(() => scriptFilesystemPlan(options(f, { toolchain: [declared], protectedLocations: [] }))).toThrow(declared);
    }
  });

  test("AC-9.2 an interpreter named on PATH is resolved and a missing one fails", async () => {
    const f = await fixture();
    const plan = scriptFilesystemPlan(options(f, { interpreter: ["sh"] }));
    expect(path.isAbsolute(plan.argv[0]!)).toBe(true);
    expect(plan.argv[0]).toBe(realpathSync(Bun.which("sh")!));
    expect(plan.argv.at(-1)).toBe(real(f.script));
    expect(() => scriptFilesystemPlan(options(f, { interpreter: ["definitely-not-installed-xyz"] }))).toThrow("cannot confine a command that is not installed");
  });

  test("AC-11.3 a missing declared file fails setup naming it", async () => {
    const f = await fixture();
    const missing = path.join(f.config, "assets", "absent.json");
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [missing] }))).toThrow(missing);
  });

  test("AC-11.4 a declared directory is rejected as not a regular file", async () => {
    const f = await fixture();
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.config, "assets")] }))).toThrow("is not a regular file");
  });

  test("AC-12.2 the configuration folder cannot be a working, writable, readable or toolchain root", async () => {
    const f = await fixture();
    const protectedConfig = [f.config];
    expect(() => scriptFilesystemPlan(options(f, { workspace: "", repository: f.config, protectedLocations: protectedConfig }))).toThrow(f.config);
    for (const overrides of [{ writable: [f.config] }, { readable: [f.config] }, { toolchain: [f.config] }] satisfies Partial<ScriptFilesystemOptions>[]) {
      expect(() => scriptFilesystemPlan(options(f, overrides))).toThrow(path.join(f.config, "conveyor.yaml"));
    }
  });

  test("AC-13.1 a writable root that equals, contains or lies inside a protected location is refused", async () => {
    const f = await fixture();
    for (const [writable, clash] of [
      [f.serviceHome, path.join(f.serviceHome, "data")],
      [path.join(f.serviceHome, "data"), path.join(f.serviceHome, "data")],
      [f.root, path.join(f.serviceHome, "data")],
      [path.join(f.serviceHome, "data", "conveyor.db"), path.join(f.serviceHome, "data")],
    ] as const) {
      expect(() => scriptFilesystemPlan(options(f, { writable: [writable] }))).toThrow(`protected service location ${clash}`);
    }
  });

  test("AC-13.2 toolchain directories and declared files in protected locations are refused", async () => {
    const f = await fixture();
    expect(() => scriptFilesystemPlan(options(f, { toolchain: [path.join(f.serviceHome, "data")] }))).toThrow("protected service location");
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.serviceHome, "secrets", "token")] }))).toThrow(path.join(f.serviceHome, "secrets"));
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.config, "conveyor.yaml")] }))).toThrow(path.join(f.config, "conveyor.yaml"));
  });

  test("AC-13.3 a symlink to a protected location does not bypass it", async () => {
    const f = await fixture();
    const innocent = path.join(f.config, "assets", "innocent.txt");
    const innocentDirectory = path.join(f.root, "innocent-dir");
    await symlink(path.join(f.serviceHome, "secrets", "token"), innocent);
    await symlink(path.join(f.serviceHome, "data"), innocentDirectory);
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [innocent] }))).toThrow(`resolves to ${real(path.join(f.serviceHome, "secrets", "token"))}`);
    expect(() => scriptFilesystemPlan(options(f, { writable: [innocentDirectory] }))).toThrow(`protected service location ${real(path.join(f.serviceHome, "data"))}`);
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.config, "assets", "data.json")] }))).not.toThrow();
  });

  test("AC-13.4 a refused setup starts nothing", async () => {
    const f = await fixture();
    const sentinel = path.join(f.root, "ran");
    await writeFile(f.script, `echo ran > ${sentinel}\n`);
    expect(() => scriptFilesystemCommand(options(f, { writable: [f.serviceHome] }))).toThrow("protected service location");
    expect(existsSync(sentinel)).toBe(false);
  });

  test("AC-13.5 a declared asset beside a protected document is not refused", async () => {
    const f = await fixture();
    const settings = options(f, { readableFiles: [path.join(f.config, "assets", "data.json")], protectedLocations: [path.join(f.config, "conveyor.yaml"), f.serviceHome] });
    expect(() => scriptFilesystemPlan(settings)).not.toThrow();
  });

  test("AC-16.2 resolver and trust-store mounts exist only for host paths that exist", async () => {
    const f = await fixture();
    const mounts = scriptFilesystemPlan(options(f)).mounts;
    for (const host of ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) expect(mounts.includes(host)).toBe(existsSync(host));
    expect(mounts.includes("/etc/ssl/certs")).toBe(existsSync("/etc/ssl/certs"));
  });
});

describeSandbox("script filesystem: private directories and writable roots", () => {
  test("AC-5.1 a write under HOME lands in the private home", async () => {
    const f = await fixture();
    const result = await run(f, "mkdir -p $HOME/.cache/x && echo hi > $HOME/.cache/x/f");
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.home, ".cache", "x", "f"), "utf8")).toBe("hi\n");
  });

  test("AC-5.2 the service user's real home is not reachable", async () => {
    const f = await fixture();
    const result = await run(f, `ls -A ${homedir()} 2>&1; echo HOME=$HOME`);
    const lines = result.out.split("\n");
    expect(lines).toContain(`HOME=${real(f.home)}`);
    for (const entry of readdirSync(homedir())) expect(lines).not.toContain(entry);
  });

  test("AC-6.1 a write under TMPDIR lands in the private scratch directory", async () => {
    const f = await fixture();
    const result = await run(f, "echo s > $TMPDIR/out.txt");
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.scratch, "out.txt"), "utf8")).toBe("s\n");
  });

  test("AC-6.2 /tmp is private and never reaches the host", async () => {
    const f = await fixture();
    const name = `conveyor-sfs-${process.pid}-${Date.now()}`;
    const result = await run(f, `echo x > /tmp/${name}`);
    expect(result.code).toBe(0);
    expect(existsSync(`/tmp/${name}`)).toBe(false);
  });

  test("AC-7.1 a resolved writable root is writable", async () => {
    const f = await fixture();
    const result = await run(f, `mkdir ${f.extraRoot}/sub && echo w > ${f.extraRoot}/sub/f`, { writable: [f.extraRoot] });
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.extraRoot, "sub", "f"), "utf8")).toBe("w\n");
  });

  test("AC-7.2 paths outside the writable set stay read-only", async () => {
    const f = await fixture();
    const sibling = path.join(f.root, "ro-sibling");
    await mkdir(sibling);
    const result = await run(f, `
      echo x > ${sibling}/f 2>/dev/null && echo sibling-written || echo sibling-denied
      echo x > /usr/zz 2>/dev/null && echo usr-written || echo usr-denied
      mkdir /newdir 2>/dev/null && echo new-written || echo new-denied
      echo w > ${f.extraRoot}/f && echo root-written
    `, { writable: [f.extraRoot], readable: [sibling] });
    expect(result.out.trim().split("\n")).toEqual(["sibling-denied", "usr-denied", "new-denied", "root-written"]);
    expect(existsSync(path.join(sibling, "f"))).toBe(false);
  });

  test("AC-7.3 a symlinked writable root is writable through the egress launch", async () => {
    const f = await fixture();
    const link = path.join(f.root, "extra-link");
    await symlink(f.extraRoot, link);
    const result = await run(f, `echo w > ${real(f.extraRoot)}/f`, { writable: [link] }, "egress");
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.extraRoot, "f"), "utf8")).toBe("w\n");
  });
});

describeSandbox("script filesystem: toolchain, interpreter and files", () => {
  test("AC-8.1 a toolchain directory is readable", async () => {
    const f = await fixture();
    const result = await run(f, `cat ${f.toolchain}/lib/data.txt; sh ${f.toolchain}/bin/tool.sh`, { toolchain: [f.toolchain] });
    expect(result.code).toBe(0);
    expect(result.out).toBe("dtool-ran\n");
  });

  test("AC-8.2 the toolchain mount is read-only", async () => {
    const f = await fixture();
    const result = await run(f, `
      echo x > ${f.toolchain}/lib/new 2>/dev/null && echo created || echo create-denied
      rm ${f.toolchain}/lib/data.txt 2>/dev/null && echo removed || echo remove-denied
    `, { toolchain: [f.toolchain] });
    expect(result.out.trim().split("\n")).toEqual(["create-denied", "remove-denied"]);
    expect(await readFile(path.join(f.toolchain, "lib", "data.txt"), "utf8")).toBe("d");
    expect(existsSync(path.join(f.toolchain, "lib", "new"))).toBe(false);
  });

  test("AC-9.1 the configured interpreter is mounted read-only as an exact file", async () => {
    const f = await fixture();
    const runner = path.join(f.interp, "runner");
    await writeFile(runner, '#!/bin/sh\necho interp-ran\nexec sh "$@"\n');
    await chmod(runner, 0o755);
    await writeFile(path.join(f.interp, "other"), "other");
    const first = await run(f, "echo script-ran", { interpreter: [runner] });
    expect(first.code).toBe(0);
    expect(first.out).toBe("interp-ran\nscript-ran\n");
    const second = await run(f, `
      test -x ${runner} && echo executable
      echo x >> ${runner} 2>/dev/null && echo appended || echo append-denied
      test -e ${f.interp}/other && echo sibling-visible || echo sibling-hidden
    `, { interpreter: [runner] });
    expect(second.out.trim().split("\n")).toEqual(["interp-ran", "executable", "append-denied", "sibling-hidden"]);
    expect(await readFile(runner, "utf8")).toBe('#!/bin/sh\necho interp-ran\nexec sh "$@"\n');
  });

  test("AC-10.1 a configuration-directory script is mounted read-only", async () => {
    const f = await fixture();
    const first = await run(f, "echo job-ran");
    expect(first.out).toBe("job-ran\n");
    const second = await run(f, `echo job-ran\necho x >> ${f.script} 2>/dev/null && echo appended || echo append-denied`);
    expect(second.out).toBe("job-ran\nappend-denied\n");
    expect(await readFile(f.script, "utf8")).toBe(`echo job-ran\necho x >> ${f.script} 2>/dev/null && echo appended || echo append-denied`);
  });

  test("AC-10.2 a symlinked script is mounted by its canonical source", async () => {
    const f = await fixture();
    await writeFile(f.script, "echo job-ran\n");
    const link = path.join(f.config, "scripts", "link.sh");
    await symlink(f.script, link);
    const result = await run(f, "", { script: link });
    expect(result.code).toBe(0);
    expect(result.out).toBe("job-ran\n");
  });

  test("AC-10.3 the script is present in the egress launch", async () => {
    const f = await fixture();
    const result = await run(f, "echo job-ran", {}, "egress");
    expect(result.code).toBe(0);
    expect(result.out).toBe("job-ran\n");
  });

  test("AC-11.1 a declared auxiliary file is readable and read-only", async () => {
    const f = await fixture();
    const data = path.join(f.config, "assets", "data.json");
    const result = await run(f, `cat ${data}; echo x >> ${data} 2>/dev/null && echo appended || echo append-denied`, { readableFiles: [data] });
    expect(result.out).toBe('{"a":1}append-denied\n');
    expect(await readFile(data, "utf8")).toBe('{"a":1}');
  });

  test("AC-11.2 a declared file is an exact mount without its siblings", async () => {
    const f = await fixture();
    const data = path.join(f.config, "assets", "data.json");
    const result = await run(f, `cat ${f.config}/assets/other.json 2>&1; ls ${f.config}/assets`, { readableFiles: [data] });
    expect(result.out).toContain("No such file");
    expect(result.out).not.toContain('"b":2');
    expect(result.out.trim().split("\n").at(-1)).toBe("data.json");
  });

  test("AC-11.3 a declared file is available through the egress launch", async () => {
    const f = await fixture();
    const data = path.join(f.config, "assets", "data.json");
    const result = await run(f, `cat ${data}`, { readableFiles: [data] }, "egress");
    expect(result.out).toBe('{"a":1}');
  });

  test("AC-12.1 undeclared configuration files are unreachable", async () => {
    const f = await fixture();
    const result = await run(f, `
      for f in conveyor.yaml scripts/secret-helper.sh assets/data.json env/token.txt; do
        test -e ${f.config}/$f && echo visible:$f || echo hidden:$f
      done
      ls ${f.config}/scripts
    `);
    expect(result.out.trim().split("\n")).toEqual([
      "hidden:conveyor.yaml", "hidden:scripts/secret-helper.sh", "hidden:assets/data.json", "hidden:env/token.txt", "job.sh",
    ]);
  });
});

describeSandbox("script filesystem: protected service state", () => {
  const probe = (f: Files) => `
    for f in ${f.serviceHome}/data/conveyor.db ${f.serviceHome}/secrets/token ${f.serviceHome}/logs/service.log ${f.config}/conveyor.yaml; do
      cat $f 2>&1
      test -e $f && echo visible || echo hidden
    done
  `;
  const expected = "hidden\nhidden\nhidden\nhidden";

  test("AC-14.1 synthetic protected state is invisible", async () => {
    const f = await fixture();
    const result = await run(f, probe(f));
    expect(result.out.replace(/cat: [^\n]*\n/g, "").trim()).toBe(expected);
    expect(result.out).not.toContain("service-token");
  });

  test("AC-14.2 a protected file inside the working folder is masked", async () => {
    const f = await fixture();
    const result = await run(f, "cat conveyor.local.secret; echo; cat ordinary.txt", {
      workspace: "", repository: f.repo, protectedLocations: [path.join(f.repo, "conveyor.local.secret")],
    });
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("TOP-SECRET-TEXT");
    expect(result.out).toContain("ordinary");
  });

  test("AC-14.3 protected state is invisible through the egress launch", async () => {
    const f = await fixture();
    const result = await run(f, probe(f), {}, "egress");
    expect(result.out.replace(/cat: [^\n]*\n/g, "").trim()).toBe(expected);
  });
});

describeSandbox("script filesystem: host resolver files and trust store", () => {
  test("AC-15.1 resolver files are readable and read-only", async () => {
    const f = await fixture();
    for (const file of ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"]) {
      const result = await run(f, `
        test -e ${file} || { echo absent; exit 0; }
        cat ${file}
        echo x >> ${file} 2>/dev/null && echo appended || echo append-denied
      `);
      if (existsSync(file)) {
        expect(result.out).toBe(`${readFileSync(file, "utf8")}append-denied\n`);
        const mounts = scriptFilesystemPlan(options(f)).mounts;
        const index = mounts.indexOf(file);
        expect(mounts.slice(index - 2, index + 1)).toEqual(["--ro-bind", realpathSync(file), file]);
      } else {
        expect(result.out).toBe("absent\n");
      }
    }
  });

  test("AC-15.2 a symlinked resolver file is exposed by its canonical source in both launches", async () => {
    const f = await fixture();
    const file = "/etc/resolv.conf";
    if (!existsSync(file) || !lstatSync(file).isSymbolicLink()) return;
    for (const mode of ["filesystem", "egress"] as const) {
      const result = await run(f, `cat ${file}\necho x >> ${file} 2>/dev/null && echo appended || echo append-denied`, {}, mode);
      expect(result.out).toBe(`${readFileSync(realpathSync(file), "utf8")}append-denied\n`);
    }
  });

  test("AC-16.1 the CA trust store is readable and read-only in both launches", async () => {
    const f = await fixture();
    const store = "/etc/ssl/certs";
    if (!existsSync(store)) return;
    const count = readdirSync(store).length;
    for (const mode of ["filesystem", "egress"] as const) {
      const result = await run(f, `
        ls ${store} | wc -l
        echo x > ${store}/zz 2>/dev/null && echo written || echo write-denied
        rm -f ${store}/ca-certificates.crt 2>/dev/null && echo removed || echo remove-denied
      `, {}, mode);
      const [listed, written, removed] = result.out.trim().split("\n");
      expect(Number(listed)).toBe(count);
      expect([written, removed]).toEqual(["write-denied", "remove-denied"]);
    }
    expect(readdirSync(store).length).toBe(count);
  });
});

function git(cwd: string, ...args: string[]): string {
  const child = Bun.spawnSync(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

describeSandbox("script filesystem: linked worktrees", () => {
  async function repositories() {
    const f = await fixture();
    const source = path.join(f.root, "source");
    const other = path.join(f.root, "other");
    await mkdir(source);
    git(source, "init", "--quiet", "-b", "main");
    await writeFile(path.join(source, "file"), "base\n");
    git(source, "add", ".");
    git(source, "commit", "--quiet", "-m", "base");
    await rm(f.workspace, { recursive: true });
    git(source, "worktree", "add", "--quiet", "-b", "feature", f.workspace, "main");
    git(source, "worktree", "add", "--quiet", "-b", "other", other, "main");
    git(source, "pack-refs", "--all");
    const common = path.join(real(source), ".git");
    await mkdir(path.join(common, "hooks"), { recursive: true });
    await writeFile(path.join(common, "hooks", "pre-commit"), "hook-secret");
    await writeFile(path.join(common, "worktrees", "other", "marker-private"), "private");
    return { f, source, other, common, head: git(source, "rev-parse", "main") };
  }
  const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "C", GIT_AUTHOR_EMAIL: "c@example.com", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com" };
  const overrides = (f: Files): Partial<ScriptFilesystemOptions> => ({
    runtime: ["/usr/bin/git"], env: { PATH: process.env.PATH ?? "", HOME: f.home, TMPDIR: f.scratch, ...gitEnv },
  });
  const read = "git log --format=%s -1; git cat-file -p HEAD:file; git rev-parse main";

  test("AC-3.1 Git reads shared objects and refs", async () => {
    const { f, head } = await repositories();
    const result = await run(f, read, overrides(f));
    expect(result.out).toBe(`base\nbase\n${head}\n`);
  });

  test("AC-3.2 a linked worktree's Git access is read-only", async () => {
    const { f, common } = await repositories();
    const before = [readdirSync(path.join(common, "objects")), readdirSync(path.join(common, "refs", "heads"))];
    const result = await run(f, `
      git commit --allow-empty -m x >/dev/null 2>&1 && echo committed || echo commit-denied
      touch ${common}/objects/zz 2>/dev/null && echo touched || echo touch-denied
    `, overrides(f));
    expect(result.out.trim().split("\n")).toEqual(["commit-denied", "touch-denied"]);
    expect([readdirSync(path.join(common, "objects")), readdirSync(path.join(common, "refs", "heads"))]).toEqual(before);
  });

  test("AC-3.3 Git works in the egress launch", async () => {
    const { f, head } = await repositories();
    const result = await run(f, read, overrides(f), "egress");
    expect(result.out).toBe(`base\nbase\n${head}\n`);
  });

  const hidden = (f: Files, common: string, other: string) => `
    test -e ${common}/worktrees/other && echo admin-visible || echo admin-hidden
    ls ${common}/worktrees
    cat ${common}/worktrees/other/HEAD 2>&1
    cat ${common}/worktrees/other/marker-private 2>&1
    test -e ${other} && echo checkout-visible || echo checkout-hidden
  `;

  test("AC-4.1 another worktree's private metadata is inaccessible", async () => {
    const { f, common, other } = await repositories();
    const result = await run(f, hidden(f, common, other), overrides(f));
    expect(result.out).toContain("admin-hidden");
    expect(result.out).toContain("checkout-hidden");
    expect(result.out).toContain("workspace");
    expect(result.out.split("\n")).not.toContain("private");
    expect(result.out).not.toContain("refs/heads/other");
    expect(result.out.match(/No such file/g)?.length).toBe(2);
  });

  test("AC-4.2 only the exact shared Git paths of the source repository are reachable", async () => {
    const { f, common } = await repositories();
    const result = await run(f, `cat ${common}/hooks/pre-commit 2>&1; ls ${common}`, overrides(f));
    expect(result.out).not.toContain("hook-secret");
    expect(result.out).toContain("No such file");
    const listed = result.out.split("\n").filter((line) => !line.startsWith("cat:")).map((line) => line.trim()).filter(Boolean);
    for (const entry of listed) expect(["objects", "refs", "logs", "packed-refs", "config", "info", "worktrees"]).toContain(entry);
    expect(listed).not.toContain("hooks");
  });

  test("AC-4.3 another worktree's metadata is hidden in the egress launch", async () => {
    const { f, common, other } = await repositories();
    const result = await run(f, hidden(f, common, other), overrides(f), "egress");
    expect(result.out).toContain("admin-hidden");
    expect(result.out).toContain("checkout-hidden");
    expect(result.out.split("\n")).not.toContain("private");
    expect(result.out.match(/No such file/g)?.length).toBe(2);
  });
});
