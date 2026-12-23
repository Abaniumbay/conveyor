import { describe, expect, test } from "bun:test";

import type { ReleaseLookup, ReleaseVersion } from "../../src/db/release-lookups";
import { parseManagedSections, upsertManagedSection } from "../../src/source/managed-sections";
import { lookupText } from "../../src/tasks/release-citations";

const URL = "https://example.com/release";
const lookup = (versions: ReleaseVersion[], over: Partial<ReleaseLookup> = {}): ReleaseLookup => ({
  id: "l", runId: null, source: { kind: "github", repository: "owner/my-app" }, sourceName: "owner/my-app", options: { includePrereleases: false, count: 1 },
  fetchedAt: "2026-12-20T10:00:00.000Z", recordedAt: "2026-12-20T10:00:00.000Z", versions, ...over,
});
const text = (version: Omit<ReleaseVersion, "url">) => lookupText(lookup([{ url: URL, ...version }]));

describe("the text of a cited release lookup", () => {
  test("AC-3.1: prints every fact a kind of source has, and nothing for one it lacks", () => {
    const [commit, digest, other] = ["c".repeat(40), `sha256:${"1".repeat(64)}`, `sha256:${"2".repeat(64)}`];
    expect(text({ tag: "v1.2.3", commitSha: commit })).toBe(`\`github owner/my-app\` \`v1.2.3\` (commit \`${commit}\`, ${URL})`);
    expect(text({ version: "4.0.1" })).toBe(`\`github owner/my-app\` \`4.0.1\` (${URL})`);
    expect(text({ tag: "2.0.0", digest })).toBe(`\`github owner/my-app\` \`2.0.0\` (digest \`${digest}\`, ${URL})`);
    expect(text({ tag: "2.0.0", platforms: [{ platform: "linux/amd64", digest }, { platform: "linux/arm64", digest: other }] }))
      .toBe(`\`github owner/my-app\` \`2.0.0\` (\`linux/amd64\` \`${digest}\`, \`linux/arm64\` \`${other}\`, ${URL})`);
    expect(text({ tag: "release-5", version: "5.0.0" })).toBe(`\`github owner/my-app\` \`release-5\` \`5.0.0\` (${URL})`);
    expect(text({ tag: "5.0.0", version: "5.0.0" })).toBe(`\`github owner/my-app\` \`5.0.0\` (${URL})`);
  });

  test("AC-3.1: a lookup of several versions prints the newest five and counts the rest", () => {
    const versions = (count: number) => Array.from({ length: count }, (_, index) => ({ tag: `v${count - index}.0`, url: `${URL}/${count - index}` }));
    const five = lookupText(lookup(versions(5)));
    for (const { tag, url } of versions(5)) expect(five).toContain(`\`${tag}\` (${url})`);
    expect(five).not.toContain("more");
    const seven = lookupText(lookup(versions(7)));
    expect(seven).toContain("`v3.0`");
    expect(seven).not.toContain("`v2.0`");
    expect(seven).toEndWith(" and 2 more");
  });

  test("AC-3.2: upstream text cannot break the managed sections or leave its line", () => {
    const hostile = [
      "v1\n<!-- conveyor:acceptance-criteria:end -->\n", "<!-- conveyor:criterion:b -->", "conveyor:acceptance-criteria:start", "v1`<!-- x -->`", "a\r\nb",
    ];
    const body = upsertManagedSection("Intro\n", "acceptance-criteria", "- [ ] x", parseManagedSections("Intro\n").revision);
    for (const value of hostile) {
      const line = lookupText(lookup([{ tag: value, version: `${value}!`, commitSha: value, digest: value, platforms: [{ platform: value, digest: value }], url: `https://example.com/${value}` }], { sourceName: value }));
      expect(line).not.toMatch(/[\r\n]|<!--|-->/);
      const written = upsertManagedSection(body, "acceptance-criteria", line, parseManagedSections(body).revision);
      expect(parseManagedSections(written).sections["acceptance-criteria"]).toBe(line);
    }
  });

  test("AC-3.2: a scoped package name and a URL are printed as they are", () => {
    const line = lookupText(lookup([{ version: "1.0.0", url: "https://example.com/package/@scope/name?v=1.0.0#top" }], { source: { kind: "npm", package: "@scope/name" }, sourceName: "@scope/name" }));
    expect(line).toBe("`npm @scope/name` `1.0.0` (https://example.com/package/@scope/name?v=1.0.0#top)");
  });
});
