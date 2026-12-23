import { afterEach, describe, expect, test } from "bun:test";

import { names, pubPackage, pubVersion, registryWorld, type RegistryWorld } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const url = (name: string) => `https://pub.dev/api/packages/${name}`;

describe("pub.dev", () => {
  test("AC-4.1: returns the latest stable version that was not retracted, with its page and publish time", async () => {
    w = await registryWorld({ [url("http")]: pubPackage(
      pubVersion("1.0.0", "2023-01-01T00:00:00Z"), pubVersion("1.2.0", "2024-05-05T12:00:00Z"), pubVersion("1.3.0", "2024-06-01T00:00:00Z", true),
      pubVersion("1.4.0-beta.1"), pubVersion("2.0.0-dev.1"),
    ) });
    expect(await w.versions("pub", "http")).toEqual([{ version: "1.2.0", url: "https://pub.dev/packages/http/versions/1.2.0", publishedAt: "2024-05-05T12:00:00Z" }]);
  });

  test("AC-4.2: the listing order does not matter, and a retracted version stays out even with prereleases", async () => {
    w = await registryWorld({ [url("http")]: pubPackage(
      pubVersion("1.0.0"), pubVersion("2.0.0-dev.1"), pubVersion("1.5.0"), pubVersion("1.6.0", undefined, true), pubVersion("2.0.0-beta.1"),
    ) });
    // Semver orders identifiers as text: "dev" comes after "beta".
    expect(names(await w.versions("pub", "http", { count: 3, includePrereleases: true }))).toEqual(["2.0.0-dev.1", "2.0.0-beta.1", "1.5.0"]);
    expect(names(await w.versions("pub", "http", { count: 5 }))).toEqual(["1.5.0", "1.0.0"]);
  });

  test("AC-4.1: a later build of the same version is the higher one", async () => {
    w = await registryWorld({ [url("maps")]: pubPackage(pubVersion("0.2.0+9"), pubVersion("0.2.0+10"), pubVersion("0.2.0"), pubVersion("0.2.0+1")) });
    const versions = await w.versions("pub", "maps", { count: 20 });
    expect(names(versions)).toEqual(["0.2.0+10", "0.2.0+9", "0.2.0+1", "0.2.0"]);
    expect(versions[0]?.url).toBe("https://pub.dev/packages/maps/versions/0.2.0%2B10");
  });
});
