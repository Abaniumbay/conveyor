import { afterEach, describe, expect, test } from "bun:test";

import { component, crate, cratesPackage, espressifComponent, npmPackage, outputOf, pubPackage, pubVersion, pypiFile, pypiPackage, registryWorld, type RegistryWorld, type ScriptedAnswer } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const OLD = "2024-01-01T00:00:00Z";

/** Each package's 2.0.0 has no date; its 1.0.0 has one. */
const undated: Array<{ kind: string; name: string; url: string; page: string; answer: ScriptedAnswer }> = [
  {
    kind: "npm", name: "undated", url: "https://registry.npmjs.org/undated", page: "https://www.npmjs.com/package/undated/v/2.0.0",
    answer: npmPackage({ "1.0.0": OLD, "2.0.0": null }),
  },
  {
    kind: "pypi", name: "undated", url: "https://pypi.org/pypi/undated/json", page: "https://pypi.org/project/undated/2.0.0/",
    answer: pypiPackage({ "1.0.0": [pypiFile(OLD)], "2.0.0": [pypiFile(null)] }),
  },
  {
    kind: "crates", name: "undated", url: "https://crates.io/api/v1/crates/undated", page: "https://crates.io/crates/undated/2.0.0",
    answer: cratesPackage(crate("1.0.0", OLD), { num: "2.0.0", yanked: false }),
  },
  {
    kind: "pub", name: "undated", url: "https://pub.dev/api/packages/undated", page: "https://pub.dev/packages/undated/versions/2.0.0",
    answer: pubPackage(pubVersion("1.0.0", OLD), { version: "2.0.0" }),
  },
  {
    kind: "espressif", name: "espressif/led_strip", url: "https://components.espressif.com/api/components/espressif/led_strip",
    page: "https://components.espressif.com/components/espressif/led_strip/versions/2.0.0",
    answer: espressifComponent(component("1.0.0", OLD), { version: "2.0.0", yanked_at: null }),
  },
];

describe("a version without a publish date", () => {
  for (const { kind, name, url, page, answer } of undated) {
    test(`${kind === "espressif" ? "AC-6.3" : "AC-6.1"}: ${kind} leaves the date out and keeps the older version's own`, async () => {
      w = await registryWorld({ [url]: answer });
      const returned = async (options = {}) => (JSON.parse(JSON.stringify(outputOf(await w.latest(kind, name, options)))) as { versions: unknown[] }).versions;
      expect(await returned()).toStrictEqual([{ version: "2.0.0", url: page }]);
      expect(await returned({ count: 2 })).toStrictEqual([{ version: "2.0.0", url: page }, { version: "1.0.0", url: page.replace("2.0.0", "1.0.0"), publishedAt: OLD }]);
    });
  }

  test("AC-6.2: a date that cannot be read is left out", async () => {
    w = await registryWorld({ "https://registry.npmjs.org/bad-date": npmPackage({ "1.0.0": "not-a-date" }) });
    expect(await w.versions("npm", "bad-date")).toStrictEqual([{ version: "1.0.0", url: "https://www.npmjs.com/package/bad-date/v/1.0.0" }]);
  });
});
