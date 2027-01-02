import type { FindingPriority, FindingType } from "../engine/finding-types";
import type { DeployReads } from "./deploy";

export interface ChangeRequest {
  id: string;
  number: number;
  url: string;
  state: "open" | "closed" | "merged" | string;
  headSha: string;
  draft: boolean;
  mergeable: boolean | null;
  mergedAt?: string | null;
  /** The change request's description (Markdown); empty when it has none. */
  body?: string;
}

export interface ChangeDelivery {
  change: ChangeRequest;
  checks: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    url: string | null;
    startedAt: string | null;
    completedAt: string | null;
  }>;
  /** GitHub compatibility projection retained while consumers migrate to `change`. */
  pullRequest?: {
    number: number;
    url: string;
    state: string;
    merged: boolean;
    mergedAt: string | null;
    mergeCommitSha: string | null;
    draft: boolean;
    mergeState: string | null;
    headBranch: string;
    headSha: string;
    baseBranch: string;
  };
}

export interface ChangeReference {
  id: string;
  number: number;
  url: string;
  state: string;
}

export type BranchPushResult =
  | { pushed: true }
  | { pushed: false; status: "changes-requested"; reason: string };

/** Why a code host refused a merge after it observed the live change. */
export type MergeRefusal = "head-moved" | "conflict" | "outdated" | "blocked";

export interface MergeChangeResult {
  merged: boolean;
  sha?: string;
  refusal?: MergeRefusal;
  reason?: string;
}

export interface ChangeBranchState {
  headSha: string;
  behind: boolean;
  conflict: boolean | null;
}

export type UpdateChangeBranchResult = { updated: true } | { updated: false; reason: string };

/** A review artifact of the code host's native review (a thread or a changes-requested review), as a finding source. */
export interface ReviewArtifact {
  /** Stable key of the artifact on the host; dedupes imports. */
  providerKey: string;
  author: string | null;
  /** Whether the repository's current trust policy permits this artifact to become a finding. */
  trusted: boolean;
  body: string;
  url: string;
  path: string | null;
  line: number | null;
  resolved: boolean;
}

/** A review thread of the code host's native review, whether or not it becomes a finding. */
export interface ReviewThreadState {
  /** Stable key of the thread on the host (the one `ReviewArtifact` uses for the same thread). */
  providerKey: string;
  /** Author of the thread's first comment. */
  author: string | null;
  /** Link to the thread's first comment. */
  url: string;
  /** Whether the thread blocks a merge while open: started by the owner or a contributor, a bot, or Conveyor. */
  counted: boolean;
  resolved: boolean;
  /** The finding Conveyor started the thread for; absent for any other thread. */
  findingId?: string;
  /** Every comment in order; `own` ones are Conveyor's answers, `counted` ones are by a counted account. */
  comments: Array<{ counted: boolean; own: boolean }>;
}

/** A published release and the commit its tag points to. */
export interface CodeHostRelease {
  tag: string;
  commitSha: string;
  url: string;
  publishedAt: string;
}

export type ReleasesResult =
  | { found: true; releases: CodeHostRelease[] }
  | { found: false; reason: "repository-not-found" | "no-releases" | "no-stable-release" }
  /** A release's tag does not lead to a commit. */
  | { found: false; reason: "unresolved-tag"; tag: string };

/** One entry of a repository folder. */
export interface CodeHostEntry {
  name: string;
  type: "file" | "dir";
  size: number;
}

/**
 * A file or folder of a repository at the commit a ref resolved to. A file over `maxBytes` is
 * reported with its size and without its bytes.
 */
export type RepositoryContentResult =
  | { found: true; kind: "file"; commitSha: string; size: number; bytes: Uint8Array | null }
  | { found: true; kind: "dir"; commitSha: string; entries: CodeHostEntry[] }
  | { found: false; reason: "repository-not-found" | "ref-not-found" | "path-not-found" };

export interface CodeHost extends Partial<DeployReads> {
  /** The repository's visibility as the host says now, for any repository it shows Conveyor. Throws when the host cannot say. */
  repositoryVisibility?(input: { repository: string }): Promise<"public" | "private">;
  /** A file or folder of any repository the host shows Conveyor, at a branch, tag or commit; `path` is empty for the root. */
  readRepositoryContent?(input: { repository: string; path: string; ref: string; maxBytes: number }): Promise<RepositoryContentResult>;
  /**
   * The newest `count` releases of any repository on the host, newest first, never a draft. Without
   * prereleases, a single one is the release the host marks as latest. Reads the host afresh.
   */
  listReleases?(input: { repository: string; includePrereleases: boolean; count: number }): Promise<ReleasesResult>;
  /** The commit a branch of the repository points at now, or null when it has none; optional so a host without it offers no base observation. */
  baseSha?(input: { address: string; branch: string }): Promise<string | null>;
  /** The change's head, whether its base branch has commits the head lacks, and whether the host reports a conflict (null while it does not say), read afresh. Optional: without it a branch is never updated. */
  changeBranchState?(input: { address: string; id: string }): Promise<ChangeBranchState>;
  /** Brings a branch up to date with its base, only while its head is `expectedHeadSha`. A refusal (head moved, conflict) is a result, not an error. */
  updateChangeBranch?(input: { address: string; id: string; expectedHeadSha: string }): Promise<UpdateChangeBranchResult>;
  /** Finds the currently open change for a branch without creating another one. */
  findOpenChange?(input: { address: string; branch: string }): Promise<ChangeRequest | null>;
  /** Pushes the workspace branch; with `base`, first brings it up to date with that base branch. */
  pushBranch(input: {
    address: string;
    workspace: { path: string; branch: string };
    base?: string;
  }): Promise<BranchPushResult>;
  ensureChange(input: {
    address: string;
    issueNumber: number;
    branch: string;
    base: string;
    title: string;
    closes: boolean;
  }): Promise<ChangeRequest>;
  getChange(input: { address: string; id: string }): Promise<ChangeRequest>;
  /** Reads a repository file at an immutable change head; null means that path does not exist. */
  readFileAtRevision(input: { address: string; path: string; headSha: string }): Promise<string | null>;
  /**
   * Lists every repository-relative path changed at `expectedHeadSha`, including the former path of
   * deletions and both sides of renames (deduplicated). An empty inventory is a complete success.
   * Anything else (head moved, incomplete listing, failed read) is `available: false` and carries no paths.
   */
  listChangedPaths(input: { address: string; id: string; expectedHeadSha: string }): Promise<ChangedPathsResult>;
  /** Returns a stable source URL for a repository file, optionally pinned to a line, at an immutable change head. */
  sourceFileUrl(input: { address: string; path: string; headSha: string; line?: number }): string;
  mergeChange(input: {
    address: string;
    id: string;
    method: "squash";
    /** Only squash this head: the host refuses when the change's head has moved. */
    expectedHeadSha?: string;
  }): Promise<MergeChangeResult>;
  /** Writes the criteria checklist into the change's description as a Conveyor-managed section; human text is kept. */
  setChangeChecklist(input: { address: string; id: string; markdown: string }): Promise<void>;
  /** Writes the agent's explanation into the change's description as a Conveyor-managed section; human text is kept. */
  setChangeDescription(input: { address: string; id: string; markdown: string }): Promise<ChangeRequest>;
  getChangeDelivery(input: {
    address: string;
    id: string;
  }): Promise<ChangeDelivery>;
  /**
   * Projects a finding onto the change: an inline review comment at path/line of `headSha` when
   * the host accepts that position, otherwise a managed change comment carrying the finding id.
   * `projection` is an opaque reference for `resolveFindingProjection`.
   */
  createFinding(input: {
    address: string;
    id: string;
    findingId: string;
    body: string;
    headSha: string;
    /** Shown in the projected comment. */
    type?: FindingType;
    priority?: FindingPriority;
    path?: string;
    line?: number;
  }): Promise<{ url: string; projection: string }>;
  /**
   * Marks a finding's projection resolved: `message` as a reply on an inline comment (whose thread is
   * then resolved) or as the heading of a managed comment, plus a thumbs up (fixed) or down (invalid).
   * Throws unless the thread is resolved; repeating the call after a failure neither repeats the reply nor fails.
   */
  resolveFindingProjection(input: {
    address: string;
    id: string;
    findingId: string;
    projection: string;
    body: string;
    type?: FindingType;
    priority?: FindingPriority;
    actor: string;
    verdict: FindingVerdict;
    message: string;
  }): Promise<void>;
  /**
   * Shows a finding that did not block the review as won't fix, and settles its thread: `message` as a reply on an inline
   * comment (whose thread is then resolved) or as the heading of a managed comment. The finding is already closed as won't fix in Conveyor.
   * Safe to repeat: a reply already there is not posted again, a resolved thread is not resolved again. A thread with a counted reply nobody answered is left as it is and the call throws, so that reply still blocks.
   */
  projectAdvisoryFinding(input: {
    address: string;
    id: string;
    findingId: string;
    projection: string;
    body: string;
    type?: FindingType;
    priority?: FindingPriority;
    message: string;
    /** Accounts whose replies count, as for `listReviewThreadStates`. */
    extraTrustedLogins?: readonly string[];
  }): Promise<void>;
  /**
   * Answers and resolves a finding imported from the native review (`providerKey` from
   * `listReviewArtifacts`): `message` as a reply, a thumbs up or down, and the thread resolved.
   * Throws when the thread cannot be resolved, since an unresolved thread reopens the finding.
   */
  resolveNativeFinding(input: {
    address: string;
    id: string;
    providerKey: string;
    verdict: FindingVerdict;
    message: string;
  }): Promise<void>;
  /**
   * Deletes a branch on the host unless an open change still uses it. "absent" when it is already
   * gone, "kept" when an open change keeps it.
   */
  deleteBranch(input: { address: string; branch: string }): Promise<"deleted" | "absent" | "kept">;
  /** Native review artifacts of the change, each classified by current repository trust. */
  /** Every review thread of the change with its resolved state, for the merge gate. Throws unless all were read. */
  listReviewThreadStates(input: { address: string; id: string; extraTrustedLogins?: readonly string[] }): Promise<ReviewThreadState[]>;
  listReviewArtifacts(input: { address: string; id: string; extraTrustedLogins?: readonly string[] }): Promise<ReviewArtifact[]>;
}

/** How an agent closed a finding: the problem is fixed, or the finding is invalid (wrong, not applicable or already satisfied). */
export type FindingVerdict = "fixed" | "invalid";

export type ChangedPathsResult =
  | { available: true; paths: string[] }
  | { available: false; reason: "head-moved" | "incomplete" | "failed" };

/** A change request cannot be opened because the branch has no commits of its own. */
export class NoChangesError extends Error {
  constructor(branch: string, base: string) {
    super(`The branch ${branch} has no commits of its own beyond ${base}, so there is nothing to open a pull request for.`);
    this.name = "NoChangesError";
  }
}
