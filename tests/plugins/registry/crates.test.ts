import { afterEach, describe, expect, test } from "bun:test";

import { crate, cratesPackage, names, registryWorld, type RegistryWorld } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const url = (name: string) => `https://crates.io/api/v1/crates/${name}`;

describe("crates.io", () => {
  test("AC-3.1: returns the highest version that is neither a prerelease nor yanked, with its page and publish time", async () => {
    w = await registryWorld({ [url("serde")]: cratesPackage(
      crate("1.0.5", "2024-02-01T00:00:00Z"), crate("1.1.0", "2024-03-01T00:00:00Z", true), crate("2.0.0-alpha.1"), crate("1.0.4"),
    ) });
    expect(await w.versions("crates", "serde")).toEqual([{ version: "1.0.5", url: "https://crates.io/crates/serde/1.0.5", publishedAt: "2024-02-01T00:00:00Z" }]);
  });

  test("AC-3.2: a backport published later does not come before a higher version", async () => {
    w = await registryWorld({ [url("backport")]: cratesPackage(crate("1.9.9", "2025-02-01T00:00:00Z"), crate("2.0.0", "2025-01-01T00:00:00Z"), crate("1.9.8", "2024-12-01T00:00:00Z")) });
    expect(names(await w.versions("crates", "backport"))).toEqual(["2.0.0"]);
  });

  test("AC-3.3: a yanked version stays out even with prereleases", async () => {
    w = await registryWorld({ [url("yanked")]: cratesPackage(crate("1.0.0"), crate("1.1.0-rc.1"), crate("1.1.0", undefined, true), crate("1.2.0-beta.1")) });
    expect(names(await w.versions("crates", "yanked", { count: 20, includePrereleases: true }))).toEqual(["1.2.0-beta.1", "1.1.0-rc.1", "1.0.0"]);
    expect(names(await w.versions("crates", "yanked", { count: 20 }))).toEqual(["1.0.0"]);
  });

  test("AC-3.1: build metadata is part of a version, not a prerelease", async () => {
    w = await registryWorld({ [url("wasi")]: cratesPackage(crate("0.11.0+wasi-snapshot-preview1"), crate("0.11.1+wasi-snapshot-preview1"), crate("0.9.0")) });
    expect(await w.versions("crates", "wasi")).toMatchObject([{ version: "0.11.1+wasi-snapshot-preview1", url: "https://crates.io/crates/wasi/0.11.1%2Bwasi-snapshot-preview1" }]);
  });

  test("AC-3.4: the request names Conveyor as its client and nobody else", async () => {
    w = await registryWorld({ [url("serde")]: cratesPackage(crate("1.0.0")) });
    await w.versions("crates", "serde");
    expect(w.requests).toEqual([{ url: url("serde"), headers: { accept: "application/json", "user-agent": "Conveyor" } }]);
  });
});
