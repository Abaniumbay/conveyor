import { afterEach, describe, expect, test } from "bun:test";

import { names, npmPackage, outputOf, REGISTRY_NOW, registryWorld, type RegistryWorld } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const url = (name: string) => `https://registry.npmjs.org/${name}`;
const page = (version: string, name = "left-pad") => `https://www.npmjs.com/package/${name}/v/${version}`;

describe("npm", () => {
  test("AC-1.1: returns the highest stable version with its page and publish time, and records the lookup", async () => {
    w = await registryWorld({ [url("left-pad")]: npmPackage({
      "1.0.0": "2022-01-01T10:00:00.000Z", "1.2.0": "2023-01-01T10:00:00.000Z", "1.3.0": "2024-03-01T10:00:00.000Z", "2.0.0-beta.1": "2024-04-01T10:00:00.000Z",
    }, "1.3.0") });
    const source = { kind: "npm", name: "left-pad" };
    const versions = [{ version: "1.3.0", url: page("1.3.0"), publishedAt: "2024-03-01T10:00:00.000Z" }];
    const result = outputOf(await w.latest("npm", "left-pad"));
    expect(result).toEqual({ lookupId: expect.stringMatching(/.+/), source, fetchedAt: REGISTRY_NOW, versions });
    const { lookupId } = result as { lookupId: string };
    expect(await w.lookups()).toEqual([{
      id: lookupId, runId: "run-1", source, sourceName: "left-pad", options: { includePrereleases: false, count: 1 },
      fetchedAt: REGISTRY_NOW, recordedAt: REGISTRY_NOW, versions,
    }]);
    expect(w.requests.map((request) => request.url)).toEqual([url("left-pad")]);
  });

  test("AC-1.2: the highest version wins over the latest tag and over the newest publish time", async () => {
    w = await registryWorld({ [url("semver-order")]: npmPackage({
      "1.9.0": "2024-01-01T00:00:00.000Z", "1.10.0": "2024-02-01T00:00:00.000Z", "1.2.0": "2024-09-01T00:00:00.000Z", "9.0.0-rc.1": "2024-03-01T00:00:00.000Z",
    }, "1.9.0") });
    expect(names(await w.versions("npm", "semver-order"))).toEqual(["1.10.0"]);
  });

  test("AC-1.3: count caps the list, and prereleases appear only when asked for", async () => {
    const time = "2024-01-01T00:00:00.000Z";
    w = await registryWorld({ [url("left-pad")]: npmPackage({ "1.2.0": time, "1.3.0": time, "1.4.0-beta.1": time, "2.0.0-beta.1": time, "2.0.0-beta.2": time }) });
    expect(names(await w.versions("npm", "left-pad", { count: 20 }))).toEqual(["1.3.0", "1.2.0"]);
    expect(names(await w.versions("npm", "left-pad", { count: 3, includePrereleases: true }))).toEqual(["2.0.0-beta.2", "2.0.0-beta.1", "1.4.0-beta.1"]);
    const all = await w.versions("npm", "left-pad", { count: 20, includePrereleases: true });
    expect(names(all)).toEqual(["2.0.0-beta.2", "2.0.0-beta.1", "1.4.0-beta.1", "1.3.0", "1.2.0"]);
    expect(all.map((version) => version.url)).toEqual(names(all).map((version) => page(version!)));
  });

  test("AC-1.4: a scoped name is requested with its separator encoded and keeps it in the page URL", async () => {
    w = await registryWorld({ [url("@types%2Fnode")]: npmPackage({ "20.1.0": null, "22.0.0": null }) });
    expect(outputOf(await w.latest("npm", "@types/node"))).toMatchObject({
      source: { kind: "npm", name: "@types/node" }, versions: [{ version: "22.0.0", url: page("22.0.0", "@types/node") }],
    });
    expect(w.requests.map((request) => request.url)).toEqual([url("@types%2Fnode")]);
  });
});
