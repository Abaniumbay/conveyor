import { afterEach, describe, expect, test } from "bun:test";

import {
  attestation, digestOf, DOCKER_LIST, DOCKER_MANIFEST, entry, GHCR, HUB, imageTag, index, manifestUrl, OCI_INDEX, OCI_MANIFEST, sha256, singleImage, tokenUrl,
  type ImageHost, type Served,
} from "../../support/image-registry";
import { failureOf, outputOf, REGISTRY_NOW, registryWorld, type RegistryWorld, type ScriptedAnswer } from "../../support/registry-world";
import type { ReleaseVersion } from "../../../src/db/release-lookups";

let w: RegistryWorld;
afterEach(() => w.close());

const [AMD64, ARM64, ARMV7] = [digestOf("a"), digestOf("b"), digestOf("c")];
const NODE = index(entry("linux/amd64", AMD64), attestation(digestOf("d")), entry("linux/arm64", ARM64), entry("linux/arm/v7", ARMV7), attestation(digestOf("e")));
const TOOL = index(entry("linux/amd64", digestOf("1")), entry("linux/arm64", digestOf("2")));
const node = (served: Served = NODE) => imageTag(HUB, "library/node", "24", served);
const tool = (served: Served = TOOL) => imageTag(GHCR, "acme/tool", "1.2.3", served);

const urls = () => w.requests.map((request) => request.url);
const resolve = async (...input: Parameters<RegistryWorld["image"]>) => (outputOf(await w.image(...input)) as { versions: ReleaseVersion[] }).versions;
const failure = async (...input: Parameters<RegistryWorld["image"]>) => {
  const message = failureOf(await w.image(...input));
  expect(await w.lookups()).toEqual([]);
  return message;
};
/** Starts over with other answers, in a test that needs several worlds. */
const restart = async (answers: Record<string, ScriptedAnswer>) => {
  await w.close();
  w = await registryWorld(answers);
};

describe("an image tag with an index", () => {
  test("AC-1.1: Docker Hub gives each requested platform's manifest digest, with an anonymous pull token", async () => {
    w = await registryWorld(node());
    expect(await resolve("node:24", ["linux/amd64", "linux/arm64"])).toEqual([{
      tag: "24", digest: sha256(NODE.body), url: "https://hub.docker.com/_/node",
      platforms: [{ platform: "linux/amd64", digest: AMD64 }, { platform: "linux/arm64", digest: ARM64 }],
    }]);
    expect(urls()).toEqual([tokenUrl(HUB, "library/node"), manifestUrl(HUB, "library/node", "24")]);
    expect(w.requests.map(({ headers }) => headers.authorization?.split(" ")[0])).toEqual([undefined, "Bearer"]);
  });

  test("AC-1.2: Docker Hub's short names lead to its official images, and other names stay as they are", async () => {
    w = await registryWorld({ ...node(), ...imageTag(HUB, "someuser/app", "1", TOOL) });
    for (const reference of ["node:24", "library/node:24", "docker.io/library/node:24", "docker.io/node:24"]) {
      w.requests.length = 0;
      expect((await resolve(reference))[0]!.platforms).toEqual([{ platform: "linux/amd64", digest: AMD64 }]);
      expect(urls()).toEqual([tokenUrl(HUB, "library/node"), manifestUrl(HUB, "library/node", "24")]);
    }
    w.requests.length = 0;
    expect((await resolve("someuser/app:1"))[0]).toMatchObject({ platforms: [{ digest: digestOf("1") }], url: "https://hub.docker.com/r/someuser/app" });
    expect(urls()).toEqual([tokenUrl(HUB, "someuser/app"), manifestUrl(HUB, "someuser/app", "1")]);
  });

  test("AC-1.3: a variant is matched, and an architecture's default variant may be left out on either side", async () => {
    w = await registryWorld(node(index(entry("linux/arm/v6", digestOf("6")), entry("linux/arm/v7", ARMV7), entry("linux/arm64/v8", ARM64), entry("linux/amd64", AMD64), entry("linux/amd64/v3", digestOf("3")))));
    for (const [platform, digest] of [
      ["linux/arm/v7", ARMV7], ["linux/arm", ARMV7], ["linux/arm/v6", digestOf("6")], ["linux/arm64", ARM64], ["linux/arm64/v8", ARM64], ["linux/amd64", AMD64], ["linux/amd64/v3", digestOf("3")],
    ] as const) expect((await resolve("node:24", [platform]))[0]!.platforms).toEqual([{ platform, digest }]);
    expect(failureOf(await w.image("node:24", ["linux/arm64/v9"]))).toContain("is not published for linux/arm64/v9");
  });

  test("AC-1.3: a malformed platform, or none, is refused before any request", async () => {
    w = await registryWorld({});
    await expect(w.image("node:24", [])).rejects.toThrow("Invalid input for task release.latest");
    for (const platform of ["amd64", "", "linux/", "Linux/amd64", "linux/amd64/v1/x", "linux/../amd64"]) await expect(w.image("node:24", [platform])).rejects.toThrow(`'${platform}' is not a platform`);
    expect(w.requests).toEqual([]);
    expect(await w.lookups()).toEqual([]);
  });

  test("AC-2.1: ghcr.io gives each requested platform's manifest digest with its own pull token", async () => {
    w = await registryWorld(tool());
    expect(await resolve("ghcr.io/acme/tool:1.2.3", ["linux/amd64", "linux/arm64"])).toEqual([{
      tag: "1.2.3", digest: sha256(TOOL.body), url: "https://ghcr.io/acme/tool",
      platforms: [{ platform: "linux/amd64", digest: digestOf("1") }, { platform: "linux/arm64", digest: digestOf("2") }],
    }]);
    expect(urls()).toEqual([tokenUrl(GHCR, "acme/tool"), manifestUrl(GHCR, "acme/tool", "1.2.3")]);
  });

  test("AC-2.2: a reference to any other registry is refused without a request", async () => {
    w = await registryWorld({});
    for (const [reference, registry] of [
      ["quay.io/org/app:1", "quay.io"], ["registry.example.com/org/app:1", "registry.example.com"], ["localhost:5000/app:1", "localhost:5000"], ["localhost/app:1", "localhost"],
      ["registry-1.docker.io/library/node:24", "registry-1.docker.io"], ["ghcr.io.example.com/acme/tool:1", "ghcr.io.example.com"], ["ghcr.io:444/acme/tool:1", "ghcr.io:444"], ["internal:80/app:1", "internal:80"],
    ] as const) expect(await failure(reference)).toBe(`image ${reference} cannot be looked up: the registry ${registry} is not supported (supported: docker.io, ghcr.io)`);
    expect(w.requests).toEqual([]);
  });

  test("AC-3.1: the index digest is the hash of what was served, whether or not the registry announces it", async () => {
    w = await registryWorld({ ...node(), ...tool() });
    for (const [reference, served] of [["node:24", NODE], ["ghcr.io/acme/tool:1.2.3", TOOL]] as const) {
      const [version] = await resolve(reference);
      expect(version!.digest).toBe(sha256(served.body));
      expect(version!.platforms![0]!.digest).not.toBe(version!.digest!);
    }
    await restart(node({ ...NODE, type: `${DOCKER_LIST}; charset=utf-8`, announced: null }));
    expect((await resolve("node:24"))[0]!.digest).toBe(sha256(NODE.body));
  });

  test("AC-3.2: every successful lookup is recorded with its digests and URL", async () => {
    w = await registryWorld(node());
    const source = { kind: "image", reference: "node:24", platforms: ["linux/amd64", "linux/arm64"] };
    const versions = [{
      tag: "24", digest: sha256(NODE.body), platforms: [{ platform: "linux/amd64", digest: AMD64 }, { platform: "linux/arm64", digest: ARM64 }], url: "https://hub.docker.com/_/node",
    }];
    const first = outputOf(await w.image("node:24", source.platforms)) as { lookupId: string };
    expect(first).toEqual({ lookupId: expect.stringMatching(/.+/), source, fetchedAt: REGISTRY_NOW, versions } as never);
    const recorded = { runId: "run-1", source, sourceName: "node:24", options: { includePrereleases: false, count: 1 }, fetchedAt: REGISTRY_NOW, recordedAt: REGISTRY_NOW, versions };
    expect(await w.lookups()).toEqual([{ id: first.lookupId, ...recorded }]);
    const second = outputOf(await w.image("node:24", source.platforms)) as { lookupId: string };
    expect(second.lookupId).not.toBe(first.lookupId);
    expect(await w.lookups()).toHaveLength(2);
    expect(JSON.stringify(await w.lookups())).not.toContain("pull-");
  });
});

describe("an image tag with a single manifest", () => {
  const hosts: Array<[string, ImageHost, string, string]> = [["app:1", HUB, "library/app", OCI_MANIFEST], ["app:1", HUB, "library/app", DOCKER_MANIFEST], ["ghcr.io/acme/app:1", GHCR, "acme/app", OCI_MANIFEST]];
  for (const [reference, host, repository, type] of hosts) {
    test(`AC-4.1: ${reference} (${type}) gives the manifest's digest for the platform in its configuration`, async () => {
      const { answers, digest } = singleImage(host, repository, "1", { os: "linux", architecture: "amd64" }, type);
      w = await registryWorld(answers);
      expect((await resolve(reference))[0]).toMatchObject({ tag: "1", digest, platforms: [{ platform: "linux/amd64", digest }] });
    });
  }

  test("AC-4.2: a manifest for another platform, or for none, is not given", async () => {
    w = await registryWorld(singleImage(HUB, "library/app", "1", { os: "linux", architecture: "arm64" }).answers);
    expect(await failure("app:1")).toBe("image app:1 is not published for linux/amd64");
    expect(await failure("app:1", ["linux/arm64", "linux/amd64"])).toBe("image app:1 is not published for linux/amd64");
    await restart(singleImage(HUB, "library/app", "1", { name: "a chart, not an image" }).answers);
    expect(await failure("app:1")).toBe("image app:1 is not published for linux/amd64");
  });
});

describe("an image that cannot be resolved", () => {
  test("AC-5.1: a platform the tag does not publish is named, and nothing is recorded", async () => {
    w = await registryWorld(node());
    expect(await failure("node:24", ["linux/riscv64"])).toBe("image node:24 is not published for linux/riscv64");
  });

  test("AC-5.2: one missing platform fails the lookup, and an attestation is no platform", async () => {
    w = await registryWorld(tool(index(entry("linux/amd64", AMD64), attestation(digestOf("d")), { digest: digestOf("f") }, { ...entry("linux/s390x", digestOf("9")), mediaType: OCI_INDEX })));
    expect(await failure("ghcr.io/acme/tool:1.2.3", ["linux/amd64", "linux/s390x"])).toBe("image ghcr.io/acme/tool:1.2.3 is not published for linux/s390x");
    expect(await failure("ghcr.io/acme/tool:1.2.3", ["unknown/unknown"])).toBe("image ghcr.io/acme/tool:1.2.3 is not published for unknown/unknown");
  });

  test("AC-5.2: a platform with several manifests has no single digest", async () => {
    w = await registryWorld(node(index(entry("windows/amd64", AMD64), entry("windows/amd64", ARM64))));
    expect(await failure("node:24", ["windows/amd64"])).toBe("image node:24 has several manifests for windows/amd64, so no single digest can be given");
  });

  test("AC-6.1: a tag the registry does not know is named as given, and nothing is recorded", async () => {
    w = await registryWorld({ ...node(), ...tool() });
    expect(await failure("node:no-such-tag")).toBe("image node:no-such-tag was not found on docker.io, or is not public");
    expect(await failure("ghcr.io/acme/tool:no-such-tag")).toBe("image ghcr.io/acme/tool:no-such-tag was not found on ghcr.io, or is not public");
    expect(urls()).toContain(manifestUrl(HUB, "library/node", "no-such-tag"));
  });

  test("AC-6.2: an image the registry refuses to show is reported the same way, without its token", async () => {
    const refusal = (status: number, code: string): ScriptedAnswer => ({ respond: () => Response.json({ errors: [{ code, message: "token=pull-secret" }] }, { status }) });
    const token: ScriptedAnswer = { json: { token: "pull-secret" } };
    const [hub, ghcr] = [manifestUrl(HUB, "nosuchuser/nosuchimage", "1"), manifestUrl(GHCR, "nosuch/image", "1")];
    const cases: Array<[string, string, Record<string, ScriptedAnswer>]> = [
      ["nosuchuser/nosuchimage:1", "docker.io", { [tokenUrl(HUB, "nosuchuser/nosuchimage")]: token, [hub]: refusal(401, "UNAUTHORIZED") }],
      ["ghcr.io/nosuch/image:1", "ghcr.io", { [tokenUrl(GHCR, "nosuch/image")]: refusal(403, "DENIED") }],
      ["ghcr.io/nosuch/image:1", "ghcr.io", { [tokenUrl(GHCR, "nosuch/image")]: refusal(404, "NAME_UNKNOWN") }],
      ["ghcr.io/nosuch/image:1", "ghcr.io", { [tokenUrl(GHCR, "nosuch/image")]: token, [ghcr]: refusal(403, "DENIED") }],
    ];
    w = await registryWorld({});
    for (const [reference, registry, answers] of cases) {
      await restart(answers);
      expect(await failure(reference)).toBe(`image ${reference} was not found on ${registry}, or is not public`);
    }
  });

  test("AC-6.3: an outage or a rate limit is not an unknown image, and nothing is recorded", async () => {
    const [token, manifest] = [tokenUrl(HUB, "library/node"), manifestUrl(HUB, "library/node", "24")];
    w = await registryWorld({ ...node(), [manifest]: { respond: () => new Response("Bearer pull-secret", { status: 503 }) } });
    expect(await failure("node:24")).toBe("the image lookup of node:24 could not be made (HTTP 503); no version is known from it");
    await restart({ ...node(), [manifest]: { respond: () => new Response("toomanyrequests", { status: 429 }) } });
    expect(await failure("node:24")).toBe("the image lookup of node:24 could not be made (HTTP 429); no version is known from it");
    await restart({ ...node(), [token]: { error: new TypeError("The socket connection was closed unexpectedly") } });
    expect(await failure("node:24")).toBe("the image lookup of node:24 could not be made; no version is known from it");
  });

  test("AC-6.3: an answer that is no manifest, or not the one announced, gives no digest", async () => {
    const single = singleImage(HUB, "library/node", "24", { os: "linux", architecture: "amd64" }).answers;
    const blob = Object.keys(single).find((url) => url.includes("/blobs/"))!;
    const answers: Array<Record<string, ScriptedAnswer>> = [
      node({ ...NODE, announced: digestOf("0") }), node({ body: "<html>", type: "text/html" }), node({ body: "<html>", type: OCI_INDEX }), node({ body: "{}", type: OCI_MANIFEST }),
      node(index({ ...entry("linux/amd64", "sha256:short") })), { ...node(), [tokenUrl(HUB, "library/node")]: { json: {} } },
      { ...single, [blob]: { json: { os: "linux", architecture: "arm64" } } },
    ];
    w = await registryWorld({});
    for (const answer of answers) {
      await restart(answer);
      expect(await failure("node:24")).toBe("the answer of docker.io for image node:24 could not be read as an image manifest; no digest is known from it");
    }
  });

  test("AC-6.4: a malformed reference is refused, naming it, before any request", async () => {
    w = await registryWorld({});
    for (const reference of [
      "", "node", "node:", "Node:24", "node@sha256:abc", `node:24@${AMD64}`, "ghcr.io/acme/tool:1/../x", "../node:24", "a/../b:1", "node:24?x=1", "node:24#x", "no de:24", "https://ghcr.io/acme/tool:1", "user@ghcr.io/acme/tool:1", "/node:24", "a//b:1", `node:${"x".repeat(129)}`, `${"x".repeat(600)}:1`,
    ]) await expect(w.image(reference)).rejects.toThrow(`'${reference}' is not an image tag`);
    expect(w.requests).toEqual([]);
    expect(await w.lookups()).toEqual([]);
  });
});
