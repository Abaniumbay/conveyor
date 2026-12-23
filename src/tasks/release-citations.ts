// Citing recorded release lookups: criterion evidence and finding replies name them by id. An id counts
// only when the lookup is recorded on the same item, and both places print it with the same text.

import { z } from "zod";

import type { ReleaseLookup, ReleaseVersion } from "../db/release-lookups";
import type { TaskStore } from "./deps";

type LookupStore = Pick<TaskStore, "releaseLookups">;

/** The most versions of one lookup printed; a lookup of more says how many it leaves out. */
const MAX_PRINTED_VERSIONS = 5;

/** The ids of the lookups an input cites. */
export const lookupIds = z.array(z.string().trim().min(1));

/** Why some of the ids cannot be cited for the item, or null when every one is a lookup recorded on it. */
export function unknownLookups(store: LookupStore, issueId: string, ids: readonly string[]): string | null {
  if (ids.length === 0) return null;
  const recorded = new Set(store.releaseLookups().list(issueId).map((lookup) => lookup.id));
  const unknown = [...new Set(ids)].filter((id) => !recorded.has(id));
  if (unknown.length === 0) return null;
  return `Release lookup${unknown.length === 1 ? "" : "s"} ${unknown.map((id) => `"${id}"`).join(", ")} ${unknown.length === 1 ? "is" : "are"} not recorded on this item; read release.listLookups`;
}

/** The item's lookups with these ids, each once and in the order of the ids. */
export function citedLookups(store: LookupStore, issueId: string, ids: readonly string[]): ReleaseLookup[] {
  if (ids.length === 0) return [];
  const recorded = new Map(store.releaseLookups().list(issueId).map((lookup) => [lookup.id, lookup]));
  return [...new Set(ids)].flatMap((id) => recorded.get(id) ?? []);
}

// An upstream chose this text, and it goes into bodies whose managed sections are found by their markers:
// it stays on one line and can neither open nor close a comment nor name a section.
const inert = (text: string, colon: string) => text.replace(/conveyor:(?=[a-z-]+:)/g, `conveyor${colon}`);

/** Upstream text as inline code, so a name such as `@scope/package` mentions nobody. */
const code = (text: string) =>
  `\`${inert(text, " ").replace(/[\s\u0000-\u001f\u007f]+/g, " ").replaceAll("`", "'").replaceAll("<!--", "< !--").replaceAll("-->", "-- >").trim()}\``;

const link = (url: string) => inert(url, "%3A").replace(/[\s\u0000-\u001f\u007f<>`]/g, (character) => encodeURIComponent(character));

function versionText(version: ReleaseVersion): string {
  const names = [...new Set([version.tag, version.version])].filter((name) => name !== undefined).map(code);
  const facts = [
    ...(version.commitSha === undefined ? [] : [`commit ${code(version.commitSha)}`]),
    ...(version.digest === undefined ? [] : [`digest ${code(version.digest)}`]),
    ...(version.platforms ?? []).map(({ platform, digest }) => `${code(platform)} ${code(digest)}`),
    link(version.url),
  ];
  return [...names, `(${facts.join(", ")})`].join(" ");
}

/** One lookup in text: its source, then each version's names, commit or digests and URL. */
export function lookupText(lookup: ReleaseLookup): string {
  const printed = lookup.versions.slice(0, MAX_PRINTED_VERSIONS).map(versionText);
  const more = lookup.versions.length - printed.length;
  return `${code(`${lookup.source.kind} ${lookup.sourceName}`)} ${printed.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
