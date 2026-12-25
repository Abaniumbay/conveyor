import { describe, expect, test } from "bun:test";

import { sandboxSetupError } from "../../src/runner/sandbox-failure";

const ERROR = "bwrap: No permissions to create a new namespace";

describe("the sandbox setup error of a failed command", () => {
  test("is found when the command never started, also after the harness's own exit code line", () => {
    for (const error of [ERROR, "bwrap: Can't mount proc on /newroot/proc: Operation not permitted", "error building bubblewrap command: x"]) {
      expect(sandboxSetupError(`${error}\n`)).toBe(error);
      expect(sandboxSetupError(`Exit code 1\n${error}`)).toBe(error);
    }
  });

  test("is not found in the output of a command that ran and only quotes it", () => {
    // Conveyor's own suite logs the text, and reading its sources or a log shows it.
    expect(sandboxSetupError(`WARN  Stage failed outside its tasks error="Codex sandbox could not start commands: ${ERROR}"\n1 fail`)).toBeNull();
    expect(sandboxSetupError(`codex.test.ts:493:    const files = await fixture(commandEvents("${ERROR}\\n", 1));`)).toBeNull();
  });

  test("is not found in long output, even on a line of its own", () => {
    const output = [...Array.from({ length: 200 }, (_, index) => `(pass) case ${index}`), ERROR, "(fail) one case"].join("\n");
    expect(sandboxSetupError(output)).toBeNull();
  });

  test("an ordinary failure has none", () => {
    expect(sandboxSetupError("ls: cannot access 'x': No such file or directory\n")).toBeNull();
    expect(sandboxSetupError("bwrap: execvp x: No such file or directory")).toBeNull();
    expect(sandboxSetupError(undefined)).toBeNull();
  });
});
