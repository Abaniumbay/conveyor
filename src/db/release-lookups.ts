// The release lookups Conveyor made for each item: what an upstream answered, and when. A lookup is a
// durable fact agents and reviewers can cite; it is recorded once and never edited.

import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { eventLog } from "./event-log";

/** One published version. Each source kind fills the fields its upstream has; an absent fact is left out, never estimated. */
export interface ReleaseVersion {
  /** The release's or image's tag. */
  tag?: string;
  /** The package version, for a source that publishes versions rather than tags. */
  version?: string;
  /** The commit the tag points to, with annotated tags peeled. */
  commitSha?: string;
  /** The digest the image tag names: its index, or its manifest when it has a single one. */
  digest?: string;
  /** The manifest digest of each requested platform. */
  platforms?: Array<{ platform: string; digest: string }>;
  url: string;
  publishedAt?: string;
}

/** What was looked up, as the agent asked for it; `kind` says which fields it has. */
export interface ReleaseSource {
  kind: string;
  [field: string]: unknown;
}

export interface ReleaseLookupOptions {
  includePrereleases: boolean;
  count: number;
}

export interface ReleaseLookup {
  id: string;
  runId: string | null;
  source: ReleaseSource;
  /** The source's name in text, such as `owner/my-app`. */
  sourceName: string;
  options: ReleaseLookupOptions;
  /** When the upstream answered. */
  fetchedAt: string;
  /** When this lookup was made; later than `fetchedAt` when an earlier answer was reused. */
  recordedAt: string;
  /** Newest first. */
  versions: ReleaseVersion[];
}

interface Row {
  id: string;
  run_id: string | null;
  source_name: string;
  source_json: string;
  options_json: string;
  fetched_at: string;
  recorded_at: string;
  versions_json: string;
}

const lookupOf = (row: Row): ReleaseLookup => ({
  id: row.id,
  runId: row.run_id,
  source: JSON.parse(row.source_json) as ReleaseSource,
  sourceName: row.source_name,
  options: JSON.parse(row.options_json) as ReleaseLookupOptions,
  fetchedAt: row.fetched_at,
  recordedAt: row.recorded_at,
  versions: JSON.parse(row.versions_json) as ReleaseVersion[],
});

export class ReleaseLookups {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  record(issueId: string, input: Omit<ReleaseLookup, "id">): ReleaseLookup {
    const lookup: ReleaseLookup = { id: randomUUID(), ...input };
    this.#db.transaction(() => {
      this.#db
        .query(`INSERT INTO release_lookups(id, issue_id, run_id, source_kind, source_name, source_json, options_json, fetched_at, recorded_at, versions_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          lookup.id, issueId, lookup.runId, lookup.source.kind, lookup.sourceName, JSON.stringify(lookup.source),
          JSON.stringify(lookup.options), lookup.fetchedAt, lookup.recordedAt, JSON.stringify(lookup.versions),
        );
      eventLog(this.#db).append("release.lookedUp", { lookupId: lookup.id, kind: lookup.source.kind, name: lookup.sourceName }, { issueId });
    })();
    return lookup;
  }

  /** The item's lookups, the most recently recorded first. */
  list(issueId: string): ReleaseLookup[] {
    const rows = this.#db
      .query(`SELECT id, run_id, source_name, source_json, options_json, fetched_at, recorded_at, versions_json
              FROM release_lookups WHERE issue_id = ? ORDER BY recorded_at DESC, rowid DESC`)
      .all(issueId) as Row[];
    return rows.map(lookupOf);
  }
}
