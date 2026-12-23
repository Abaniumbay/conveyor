import { afterEach, describe, expect, test } from "bun:test";

import { component, espressifComponent, names, outputOf, registryWorld, type RegistryWorld } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const NAME = "espressif/led_strip";
const URL = `https://components.espressif.com/api/components/${NAME}`;
const page = (version: string) => `https://components.espressif.com/components/${NAME}/versions/${version}`;

describe("Espressif", () => {
  test("AC-5.1: returns the highest version that is neither a prerelease nor yanked, with its page and publish time", async () => {
    w = await registryWorld({ [URL]: espressifComponent(component("3.0.0-beta.1"), component("2.6.0", undefined, true), component("2.5.0", "2023-12-01T09:00:00+00:00"), component("2.4.0")) });
    expect(outputOf(await w.latest("espressif", NAME))).toMatchObject({
      source: { kind: "espressif", name: NAME }, versions: [{ version: "2.5.0", url: page("2.5.0"), publishedAt: "2023-12-01T09:00:00+00:00" }],
    });
  });

  test("AC-5.1: a revision of a version is higher than the version, and stable", async () => {
    w = await registryWorld({ [URL]: espressifComponent(component("3.0.1"), component("3.0.1~2"), component("3.0.1~10"), component("3.0.0~1")) });
    const versions = await w.versions("espressif", NAME, { count: 20 });
    expect(names(versions)).toEqual(["3.0.1~10", "3.0.1~2", "3.0.1", "3.0.0~1"]);
    expect(versions[0]?.url).toBe(page("3.0.1~10"));
  });

  test("AC-5.2: a yanked version stays out even with prereleases", async () => {
    w = await registryWorld({ [URL]: espressifComponent(component("1.0.0"), component("1.1.0-beta.1"), component("1.1.0", undefined, true), component("1.2.0-rc.1")) });
    expect(names(await w.versions("espressif", NAME, { count: 20, includePrereleases: true }))).toEqual(["1.2.0-rc.1", "1.1.0-beta.1", "1.0.0"]);
    expect(names(await w.versions("espressif", NAME, { count: 20 }))).toEqual(["1.0.0"]);
  });

  test("AC-5.3: a name that is not namespace/name is refused before any request", async () => {
    w = await registryWorld({ [URL]: espressifComponent(component("1.0.0")) });
    for (const name of ["led_strip", "a/b/c", "/led_strip", "espressif/", ""]) {
      await expect(w.latest("espressif", name)).rejects.toThrow(`'${name}' is not the name of a package on Espressif: the name must be 'namespace/name'`);
    }
    expect(w.requests).toEqual([]);
    expect(await w.lookups()).toEqual([]);
  });
});
