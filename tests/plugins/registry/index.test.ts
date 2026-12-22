import { afterEach, describe, expect, test } from "bun:test";

import { component, crate, cratesPackage, espressifComponent, names, npmPackage, pubPackage, pubVersion, pypiFile, pypiPackage, registryWorld, type RegistryWorld } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

describe("the registry plugins", () => {
  test("AC-1.5: every kind resolves through its shipped plugin, and another kind is refused naming those allowed", async () => {
    w = await registryWorld({
      "https://registry.npmjs.org/known": npmPackage({ "1.0.0": null }),
      "https://pypi.org/pypi/known/json": pypiPackage({ "2.0.0": [pypiFile()] }),
      "https://crates.io/api/v1/crates/known": cratesPackage(crate("3.0.0")),
      "https://pub.dev/api/packages/known": pubPackage(pubVersion("4.0.0")),
      "https://components.espressif.com/api/components/espressif/known": espressifComponent(component("5.0.0")),
    });
    const kinds = [["npm", "known", "1.0.0"], ["pypi", "known", "2.0.0"], ["crates", "known", "3.0.0"], ["pub", "known", "4.0.0"], ["espressif", "espressif/known", "5.0.0"]] as const;
    for (const [kind, name, version] of kinds) expect(names(await w.versions(kind, name))).toEqual([version]);
    expect(w.requests).toHaveLength(5);

    const refused = await w.latest("rubygems", "rails").then(() => "", (error: Error) => error.message);
    expect(refused).toContain("Invalid input for task release.latest");
    for (const [kind] of kinds) expect(refused).toContain(`'${kind}'`);
    expect(w.requests).toHaveLength(5);
    expect(await w.lookups()).toHaveLength(5);
  });
});
