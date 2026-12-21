import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const read = (file: string): Promise<string> => readFile(path.join(import.meta.dir, "../..", file), "utf8");

test("AC-7.1: the configuration guide says which pi logins allow a container run and no longer says relayed logins run in Bubblewrap only", async () => {
  const text = await read("docs/configuration.md");
  expect(text).toMatch(/pi login other than an `openai` or\s+`anthropic` API key, stored in `auth.json` or taken from the key variable, or an `openai-codex` subscription login, which are relayed\) fails the setup/);
  expect(text).toMatch(/In a Bubblewrap run or in a container \(a pi agent with an effective image\), an API key for the built-in `openai` or `anthropic` provider/);
  expect(text).toMatch(/In a container run a login the relay cannot serve .* fails the setup naming the provider/);
  expect(text).not.toContain("since pi's relayed logins run in Bubblewrap only");
  expect(text).not.toContain("and so does a pi run in a container, which still fails the setup");
  const spec = await read("SPEC.md");
  expect(spec).toContain("relayed in a Bubblewrap run and in a container run");
  expect(spec).not.toContain("a `!command` key, a run in a container) keeps the private copy");
});
