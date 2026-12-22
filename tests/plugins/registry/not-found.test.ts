import { afterEach, describe, expect, test } from "bun:test";

import { cratesPackage, crate, failureOf, names, npmPackage, pubPackage, pubVersion, pypiFile, pypiPackage, registryWorld, type RegistryWorld, type ScriptedAnswer } from "../../support/registry-world";

let w: RegistryWorld;
afterEach(() => w.close());

const LEFT_PAD = "https://registry.npmjs.org/left-pad";
const notFound = (body: string): ScriptedAnswer => ({ respond: () => new Response(body, { status: 404 }) });

/** Each registry's own answer for a package it does not have. */
const unknown: Array<{ kind: string; registry: string; name: string; url: string; body: string }> = [
  { kind: "npm", registry: "npm", name: "no-such-pkg", url: "https://registry.npmjs.org/no-such-pkg", body: '{"error":"Not found"}' },
  { kind: "pypi", registry: "PyPI", name: "no-such-pkg", url: "https://pypi.org/pypi/no-such-pkg/json", body: '{"message": "Not Found"}' },
  { kind: "crates", registry: "crates.io", name: "no-such-pkg", url: "https://crates.io/api/v1/crates/no-such-pkg", body: '{"errors":[{"detail":"crate `no-such-pkg` does not exist"}]}' },
  { kind: "pub", registry: "pub.dev", name: "no_such_pkg", url: "https://pub.dev/api/packages/no_such_pkg", body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>' },
  { kind: "espressif", registry: "Espressif", name: "espressif/no_such_pkg", url: "https://components.espressif.com/api/components/espressif/no_such_pkg", body: '{"error":"ComponentNotFoundError","messages":[]}' },
];

describe("a package that cannot be looked up", () => {
  for (const { kind, registry, name, url, body } of unknown) {
    test(`AC-7.1: ${registry} does not know the package, and nothing is recorded`, async () => {
      w = await registryWorld({ [url]: notFound(body) });
      expect(failureOf(await w.latest(kind, name))).toBe(`${registry} has no package ${name}`);
      expect(w.requests.map((request) => request.url)).toEqual([url]);
      expect(await w.lookups()).toEqual([]);
    });
  }

  test("AC-7.2: an outage is not an unknown package, and nothing is recorded", async () => {
    w = await registryWorld({ [LEFT_PAD]: { respond: () => new Response("token=secret", { status: 500 }) } });
    expect(failureOf(await w.latest("npm", "left-pad"))).toBe("the npm lookup of left-pad could not be made (HTTP 500); no version is known from it");
    expect(await w.lookups()).toEqual([]);
    await w.close();
    w = await registryWorld({ [LEFT_PAD]: { error: new TypeError("Unable to connect") } });
    expect(failureOf(await w.latest("npm", "left-pad"))).toBe("the npm lookup of left-pad could not be made; no version is known from it");
    expect(await w.lookups()).toEqual([]);
  });

  test("AC-7.2: an answer that is no list of versions is named as such, and nothing is recorded", async () => {
    const answers: ScriptedAnswer[] = [
      { respond: () => new Response("<html>maintenance</html>") }, { json: { name: "left-pad" } }, { json: { versions: ["1.0.0"] } }, { json: null },
    ];
    for (const [index, answer] of answers.entries()) {
      if (index > 0) await w.close();
      w = await registryWorld({ [LEFT_PAD]: answer });
      expect(failureOf(await w.latest("npm", "left-pad"))).toBe("the answer of npm for package left-pad could not be read as a list of versions; no version is known from it");
      expect(await w.lookups()).toEqual([]);
    }
  });

  test("AC-7.2: an answer without end is given up", async () => {
    let cancelled = false;
    let served = 0;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    w = await registryWorld({ [LEFT_PAD]: { respond: () => new Response(new ReadableStream({
      pull: (controller) => {
        served += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel: () => { cancelled = true; },
    })) } });
    expect(failureOf(await w.latest("npm", "left-pad"))).toContain("the npm lookup of left-pad could not be made");
    expect(cancelled).toBe(true);
    expect(served).toBeLessThan(150 * 1024 * 1024);
    expect(await w.lookups()).toEqual([]);
  });

  test("AC-7.1: a package with nothing to return says why, and nothing is recorded", async () => {
    w = await registryWorld({
      "https://registry.npmjs.org/unpublished": { json: { name: "unpublished", time: { created: "2020-01-01T00:00:00.000Z", unpublished: { time: "2021-01-01T00:00:00.000Z", versions: ["1.0.0"] } } } },
      "https://crates.io/api/v1/crates/yanked": cratesPackage(crate("1.0.0", undefined, true)),
      "https://registry.npmjs.org/unstable": npmPackage({ "1.0.0-rc.1": null }),
    });
    expect(failureOf(await w.latest("npm", "unpublished"))).toBe("npm package unpublished has no version that is still offered");
    expect(failureOf(await w.latest("crates", "yanked"))).toBe("crates.io package yanked has no version that is still offered");
    expect(failureOf(await w.latest("npm", "unstable"))).toBe("npm package unstable has no stable version; set includePrereleases to get its prereleases");
    expect(await w.lookups()).toEqual([]);
  });

  test("AC-7.3: only the lookup that succeeded is recorded", async () => {
    w = await registryWorld({ [LEFT_PAD]: npmPackage({ "1.3.0": null }) });
    expect((await w.latest("npm", "missing")).status).toBe("fail");
    expect((await w.latest("npm", "left-pad")).status).toBe("pass");
    expect((await w.lookups()).map((lookup) => lookup.source)).toEqual([{ kind: "npm", name: "left-pad" }]);
  });

  test("AC-7.4: a name that could change the request is refused before any request", async () => {
    w = await registryWorld({});
    const refused: Array<[string, string, string[]]> = [
      ["npm", "npm", ["../admin", "a b", "x?y=1", "x#frag", "", "left-pad/../other", "..", "@types/..", "@../node", "@types/node/x", "x%2Fy", "x\n", "a".repeat(215)]],
      ["pypi", "PyPI", ["a/b", "../x", "", ".."]], ["crates", "crates.io", ["a/b", "../x", "", ".."]], ["pub", "pub.dev", ["a/b", "../x", "", ".."]],
      ["espressif", "Espressif", ["../x", "espressif/..", "espressif/a?b"]],
    ];
    for (const [kind, registry, bad] of refused) {
      for (const name of bad) await expect(w.latest(kind, name)).rejects.toThrow(`'${name.replace("\n", "\\n")}' is not the name of a package on ${registry}`);
    }
    expect(w.requests).toEqual([]);
    expect(await w.lookups()).toEqual([]);
  });

  test("AC-7.4: legitimate names are accepted", async () => {
    w = await registryWorld({
      "https://registry.npmjs.org/@types%2Fnode": npmPackage({ "1.0.0": null }), "https://registry.npmjs.org/a.b-c_d": npmPackage({ "1.0.0": null }),
      "https://pypi.org/pypi/Flask/json": pypiPackage({ "1.0.0": [pypiFile()] }), "https://pypi.org/pypi/a.b-c_d/json": pypiPackage({ "1.0.0": [pypiFile()] }),
      "https://crates.io/api/v1/crates/serde_json": cratesPackage(crate("1.0.0")), "https://pub.dev/api/packages/json_annotation": pubPackage(pubVersion("1.0.0")),
    });
    for (const [kind, name] of [["npm", "@types/node"], ["npm", "a.b-c_d"], ["pypi", "Flask"], ["pypi", "a.b-c_d"], ["crates", "serde_json"], ["pub", "json_annotation"]] as const) {
      expect(names(await w.versions(kind, name))).toEqual(["1.0.0"]);
    }
  });
});
