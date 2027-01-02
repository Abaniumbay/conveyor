import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

describe("docs/configuration.md", () => {
  test("documents the shell field, its default, its Claude Code effect and the Codex error", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    expect(text).toContain("`shell` (default `true`)");
    expect(text).toContain("a Claude Code agent is launched without `Bash` in both `--tools` and `--allowedTools`");
    expect(text).toContain("Codex reaches files only through its shell, so `shell: false` on a Codex agent fails `config check`");
  });
});

describe("docs/configuration.md Claude Code subagents", () => {
  test("documents the subagents key in the harness keys table", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const row = text.split("\n").find((line) => line.startsWith("| Claude Code |"))!;
    expect(row).not.toContain("None.");
    for (const phrase of ["`subagents`", "`Agent`", "off by default", "harness entry or on the agent", "agent's value wins", "read-only agent's subagents cannot edit", "run's usage and cost", "tools, sandbox, network rules and MCP servers"]) {
      expect(row).toContain(phrase);
    }
  });
});

describe("docs/configuration.md MCP servers", () => {
  test("AC-11.1: documents settings.mcpServers, the merge order, last level wins and agent after a repository's false", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    expect(text).toContain("`settings.mcpServers`");
    expect(text).toMatch(/root, repository, stage, harness,? (and )?agent/);
    expect(text).toContain("The last level naming a server wins");
    expect(text).toMatch(/agent[^.]*after[^.]*repository[^.]*`false`/);
    expect(text).toMatch(/changes just those fields/);
    expect(text).toMatch(/sets a server to `false` removes it/);
    expect(text).toContain("`agents.<id>.mcpServers` is the deprecated name of `agents.<id>.settings.mcpServers`");
    expect(text).toContain("setting both on one agent is an error");
    expect(text).toContain("The same levels take `settings.mcpServers` (root, repository, stage, harness entry and agent");
  });
});

describe("docs/configuration.md sandboxed script setup check", () => {
  test("AC-3.3: the config check paragraph documents sandboxSetupErrors, the folder stand-in and exit 3", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("conveyor config check` lists each effective native");
    const end = text.indexOf("**Upgrading.**", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const paragraph = text.slice(start, end);
    expect(paragraph).toContain("`sandboxSetupErrors`");
    const setup = paragraph.slice(paragraph.indexOf("also checks, without launching it"));
    expect(setup).toMatch(/reports each step that cannot by repository, stage and step with the reason/);
    expect(setup).toMatch(/redacted from the reason/);
    expect(paragraph).toMatch(/repository folder stands in for the working folder/);
    expect(paragraph).toMatch(/working-folder checks are skipped/);
    expect(paragraph).toMatch(/exit\s+code 3/);
  });
});

describe("docs/configuration.md upgrading note", () => {
  test("AC-4.1: the Upgrading paragraph names protected locations, the remedies and the reporting commands", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("**Upgrading.**");
    expect(start).toBeGreaterThan(-1);
    const paragraph = text.slice(start, text.indexOf("\n\n", start));
    expect(paragraph).toMatch(/protected\s+service locations?/);
    expect(paragraph).toContain("~/.config");
    expect(paragraph).toContain("~/.local/share");
    expect(paragraph).toContain("sandbox: false");
    expect(paragraph).toMatch(/moved|move/);
    expect(paragraph).toMatch(/granted|grant/);
    expect(paragraph).toContain("Scripts and declared paths");
    expect(paragraph).toMatch(/`conveyor config check`\s+and `conveyor doctor`\s+report/);
    expect(paragraph).toContain("conveyor config migrate --preserve-script-host --to <dir>");
  });
});

describe("docs/configuration.md container runtime", () => {
  test("AC-8.4: documents settings.containerRuntime, which a run no longer needs", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    for (const part of ["`settings.containerRuntime`", "docker", "podman", "ociRuntime"]) expect(text).toContain(part);
    expect(text).toContain("Agent runs and sandboxed script steps do not use it: they run on workers");
    expect(text).not.toContain("the root sets no `settings.containerRuntime`");
  });
});

describe("docs/configuration.md step images", () => {
  test("AC-7.1: the config check paragraph documents images, imageWarnings and digests", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("conveyor config check` lists each effective native");
    const paragraph = text.slice(start, text.indexOf("**Upgrading.**", start));
    expect(paragraph).toContain("`images`");
    for (const key of ["repository", "stage", "step", "image"]) expect(paragraph).toContain(`\`${key}\``);
    expect(paragraph).toContain("`imageWarnings`");
    expect(paragraph).toMatch(/does not change validity or the exit code/);
    expect(paragraph).toMatch(/`sandbox: false` steps\s+are not listed/);
    expect(paragraph).not.toMatch(/Steps without an image/);
    expect(paragraph).toContain("@sha256:");
  });
});

describe("docs/configuration.md container grants", () => {
  test("AC-6.4: the one Container launch section describes the granted mounts", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const sections = text.split("### Container launch").slice(1).map((part) => part.slice(0, part.indexOf("\n```")));
    expect(sections).toHaveLength(1);
    for (const section of sections) {
      const flat = section.replace(/\s+/g, " ");
      expect(flat).toMatch(/each `writableRoots` entry read-write, each `toolchainPaths` entry read-only, and each `readableFiles` entry read-only as that exact file \(its folder is not mounted\)/);
      expect(flat).toContain("at the same path inside the container");
      expect(flat).toContain("Nothing else of the host is mounted");
      expect(flat).toMatch(/protected service location or the configuration folder.*fails setup with the same message as an infrastructure error/);
      expect(flat).toMatch(/`HOME` and `TMPDIR` are fresh for every run/);
      expect(flat).not.toContain("Mounts of `writableRoots`, `toolchainPaths` and `readableFiles`");
      expect(flat).toMatch(/Caches are not part of this launch/);
    }
  });
});

describe("docs/configuration.md package cache", () => {
  test("AC-5.5: docs/configuration.md documents the setting", async () => {
    const text = (await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8")).replace(/\s+/g, " ");
    const section = text.slice(text.indexOf("### Package cache"), text.indexOf("### Access lists"));
    for (const phrase of ["settings.packageCache", "target", "absolute", "named volume", "each repository gets its own and none is shared", "Without `settings.packageCache` nothing is mounted", "`sandbox: false` host steps ignore the setting", "through `settings.environment`", "npm_config_cache", "NUGET_PACKAGES", "PUB_CACHE", "PIP_CACHE_DIR"]) {
      expect(section).toContain(phrase);
    }
  });
});

describe("docs/configuration.md writableFolders", () => {
  test("AC-19.1: shows Serena's writableFolders for a read-only agent and names the field among the definition fields", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("        serena:\n");
    const example = text.slice(start, text.indexOf("    tasks: [item.get", start));
    for (const part of ["readOnlyTools", "writableFolders: [.serena/cache, .serena/memories]", "also in a read-only worktree"]) expect(example).toContain(part);
    const bullet = text.split("\n").find((line) => line.startsWith("- `writableFolders` lists folders"))!;
    expect(bullet).toContain("also when the agent's worktree is read-only");
    expect(bullet).toContain("needs `readOnlyTools` for a read-only agent");
    expect(bullet).toContain("excluded from Git, as `gitExclude` does, without a `gitExclude` entry");
    expect(text).toMatch(/`readOnlyTools`, `gitExclude`, `writableFolders`, `toolchainPaths`/);
  });
});

describe("docs/configuration.md services", () => {
  test("AC-D.1: documents the services shape, the step-then-stage rule and the check errors, with no placement rule", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const section = text.slice(text.indexOf("### Services"), text.indexOf("### Container image"));
    for (const field of ["`repositories.<id>.services`", "`image`", "`ports`", "`environment`", "`readiness`", "`resources`", "`values`", "`settings.services`"]) expect(section).toContain(field);
    expect(section).toMatch(/own `with\.settings\.services` when set[^.]*otherwise its native stage's/);
    expect(section).not.toContain("must have the effective placement `remote`");
    expect(section).not.toContain("placement");
    for (const error of ["undeclared service", "missing readiness check", "duplicate port", "reserved loopback port"]) expect(section).toContain(error);
  });
});

describe("AC-1.5 the operator documentation describes the result", () => {
  const read = (file: string) => readFile(path.join(import.meta.dir, "../..", file), "utf8");
  test("AC-1.5: configuration.md says every run goes to a worker and needs an image, with no placement setting", async () => {
    const text = await read("docs/configuration.md");
    const image = text.split("\n").find((line) => line.startsWith("`settings.image` names the OCI image"))!;
    expect(image).toContain("Every other `script.run` step and every `agent.run` step goes to a [worker]");
    expect(image).toContain("needs an effective `settings.image`");
    const keys = text.split("\n").filter((line) => /^`settings\.[a-zA-Z]+` /.test(line)).map((line) => line.slice(0, line.indexOf(" ")));
    expect(keys).not.toContain("`settings.placement`");
    expect(text).not.toContain("settings.placement");
    expect(text).not.toContain("placement: remote");
    expect(text).not.toContain("run such an agent without an image");
  });
  test("AC-1.5: workers.md and SPEC.md carry no placement setting", async () => {
    for (const file of ["docs/workers.md", "SPEC.md"]) {
      const text = await read(file);
      for (const old of ["placement: local", "prefer-remote", "settings.placement"]) expect(text).not.toContain(old);
    }
  });
});

describe("docs/configuration.md children waiting in planning", () => {
  const read = () => readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
  const section = (text: string) => {
    const start = text.search(/^### .*[Cc]hildren.*planning.*$/m);
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = text.slice(start + 4);
    const end = rest.search(/^#{1,3} /m);
    return text.slice(start, end < 0 ? undefined : start + 4 + end);
  };

  test("AC-2.1: a section on children in planning names the three controlling settings and sits in the contents", async () => {
    const text = await read();
    const body = section(text);
    expect(body).toContain("the planning stage's `concurrency`");
    expect(body).toContain("`settings.runners`");
    expect(body).toContain("the repository's `concurrency`");
    expect(body).toContain("It waits only when one of three limits is full");
    const heading = /^### (.*)$/m.exec(body)![1]!;
    const anchor = heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
    expect(text).toContain(`- [${heading}](#${anchor})`);
    expect(text).toContain("  - [Repository concurrency](#repository-concurrency)");
  });

  test("AC-2.2: it names every cause, with the scheduler's own wording, and says the owner changes the limits", async () => {
    const text = await read();
    const body = section(text);
    const scheduler = await readFile(path.join(import.meta.dir, "../../src/app/scheduler.ts"), "utf8");
    // The phrases the board shows are taken from the scheduler's status code.
    expect(scheduler).toContain("is blocked by");
    expect(scheduler).toContain("busy:");
    expect(scheduler).toContain("slots");
    expect(body).toContain("is blocked by");
    expect(body).toMatch(/slots \d+\/\d+ busy/);
    expect(body).toContain("`settings.reconcileInterval`");
    expect(body).toMatch(/parent/);
    expect(body).toMatch(/queue/);
    expect(body).toContain("Raising a limit is a change the owner makes in the configuration; Conveyor never changes it");
    const headings = new Set([...text.matchAll(/^#{1,6} (.*)$/gm)].map((match) => match[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")));
    for (const link of body.matchAll(/\]\(#([^)]+)\)/g)) expect(headings.has(link[1]!)).toBe(true);
  });
});

describe("docs: the user namespace of a Podman container", () => {
  test("AC-18.1: a container in a pod gets keep-id from its pod, one without a pod gets --userns=keep-id itself", async () => {
    for (const file of ["configuration.md", "workers.md"]) {
      const text = await readFile(path.join(import.meta.dir, "../../docs", file), "utf8");
      expect(text).toContain("podman pod create --userns=keep-id");
      expect(text).toMatch(/without a pod[^.]*gets `--userns=keep-id` itself/);
      expect(text).toContain("Podman 4 refuses `--userns` on a container that joins a pod");
    }
    expect(await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8")).not.toContain("Rootless Podman gets `--userns=keep-id` and the same `--user`");
    expect(await readFile(path.join(import.meta.dir, "../../docs/workers.md"), "utf8")).toMatch(/the pod check/);
  });
});

/** The top-level keys the shipped declaration names in its GateContext interface. */
function declaredKeys(text: string): string[] {
  const body = /export interface GateContext \{([\s\S]*?)\n\}/.exec(text)?.[1] ?? "";
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]!);
}

describe("docs/configuration.md function gates", () => {
  test("documents function gates and every context field", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const spec = await readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8");
    const declaration = await readFile(path.join(import.meta.dir, "../../src/gates/gate-context.d.ts.txt"), "utf8");
    for (const phrase of ["enter-gate", "exit-gate", "<file>#<function>", "<home>/scripts/", "JavaScript", "TypeScript", "{ pass: boolean", "10 seconds", "no network", "no environment variables", "defaults to `retry`", "enter-gate to `stop`", "overrides.stages", "conveyor config check", "conveyor gate try", "The context (version 1)"]) {
      expect(text).toContain(phrase);
    }
    for (const key of declaredKeys(declaration)) expect(text).toContain(`\`${key}\``);
    expect(declaration).toContain("version: 1");
    expect(spec).toContain("Function gates");
    expect(spec).toContain("enter-gate");
    expect(spec).toContain("exit-gate");
  });
});
