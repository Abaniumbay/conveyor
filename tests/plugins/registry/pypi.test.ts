import { afterEach, describe, expect, test } from "bun:test";

import { names, pypiFile, pypiPackage, registryWorld, type RegistryWorld } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const url = (name: string) => `https://pypi.org/pypi/${name}/json`;

describe("PyPI", () => {
  test("AC-2.1: returns the highest release that is neither a pre-release nor yanked, with its page and upload time", async () => {
    w = await registryWorld({ [url("requests")]: pypiPackage({
      "1.0.0": [pypiFile("2023-01-05T08:00:00Z")], "1.1.0": [pypiFile("2023-06-01T09:30:00Z")], "1.2.0": [pypiFile("2023-07-01T00:00:00Z", true), pypiFile("2023-07-01T00:00:01Z", true)],
      "2.0.0rc1": [pypiFile()], "2.0.0.dev3": [pypiFile()],
    }) });
    expect(await w.versions("pypi", "requests")).toEqual([{ version: "1.1.0", url: "https://pypi.org/project/requests/1.1.0/", publishedAt: "2023-06-01T09:30:00Z" }]);
  });

  test("AC-2.1: a release with one file left is offered, dated by its first upload; one without files is not", async () => {
    w = await registryWorld({ [url("requests")]: pypiPackage({
      "1.0": [pypiFile("2023-01-03T00:00:00Z"), pypiFile("2023-01-01T00:00:00Z", true), pypiFile("2023-01-02T00:00:00Z")], "2.0": [],
    }) });
    expect(await w.versions("pypi", "requests", { count: 20 })).toEqual([{ version: "1.0", url: "https://pypi.org/project/requests/1.0/", publishedAt: "2023-01-01T00:00:00Z" }]);
  });

  test("AC-2.2: versions are ordered by PEP 440", async () => {
    w = await registryWorld({
      [url("order")]: pypiPackage(Object.fromEntries(["1.9", "1.10", "1.10.post1", "2.0a1", "2.0b2", "2.0rc1", "2.0.dev1"].map((version) => [version, [pypiFile()]]))),
      // Older uploads keep the spelling they were made with; a year-based scheme was left behind by a new epoch.
      [url("spellings")]: pypiPackage(Object.fromEntries(
        ["2013.1", "1!1.0", "1!1.0-1", "1!1.0.post1.dev2", "1!1.0-Beta.2", "1!1.0a1.dev1", "1!1.0-alpha", "1!1.0c3", "1!1.0.1.0", "not a version"].map((version) => [version, [pypiFile()]]),
      )),
    });
    expect(names(await w.versions("pypi", "order"))).toEqual(["1.10.post1"]);
    expect(names(await w.versions("pypi", "order", { count: 20, includePrereleases: true }))).toEqual(["2.0rc1", "2.0b2", "2.0a1", "2.0.dev1", "1.10.post1", "1.10", "1.9"]);
    expect(names(await w.versions("pypi", "spellings", { count: 20, includePrereleases: true }))).toEqual(
      ["1!1.0.1.0", "1!1.0-1", "1!1.0.post1.dev2", "1!1.0", "1!1.0c3", "1!1.0-Beta.2", "1!1.0a1.dev1", "1!1.0-alpha", "2013.1"],
    );
    expect(names(await w.versions("pypi", "spellings", { count: 20 }))).toEqual(["1!1.0.1.0", "1!1.0-1", "1!1.0", "2013.1"]);
  });

  test("AC-2.3: a yanked release stays out even with prereleases, and count caps the list", async () => {
    w = await registryWorld({ [url("yanked")]: pypiPackage({ "1.0": [pypiFile()], "1.1": [pypiFile(undefined, true)], "1.2rc1": [pypiFile()], "1.2": [pypiFile()] }) });
    expect(names(await w.versions("pypi", "yanked", { count: 2, includePrereleases: true }))).toEqual(["1.2", "1.2rc1"]);
    expect(names(await w.versions("pypi", "yanked", { count: 20, includePrereleases: true }))).toEqual(["1.2", "1.2rc1", "1.0"]);
  });
});
