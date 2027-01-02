// The dependencies the engine hands to non-check tasks of native stages. The IssueExecutor and the
// MCP dispatcher build one value per item; each task group declares the narrow part of it that its
// tasks use (`ItemTaskDeps`, `ChangeTaskDeps`, …), and src/tasks/catalogue.ts makes the compiler
// prove this value satisfies every group.

import type { FlakyTests } from "../db/flaky";
import type { CodeHost } from "../codehost/types";
import type { ConveyorConfig } from "../config/load";
import type { ConversationStore, EnvironmentStore, EvidenceStore, ItemStore, JournalStore, RunLogStore } from "../db/ports";

/**
 * The storage tasks may use: items, the journal, gate evidence, run logs and conversations. Accounts,
 * the event log, the provider cache, webhook deliveries and the database handle are not theirs.
 */
export type TaskStore = ItemStore & JournalStore & EvidenceStore & RunLogStore & ConversationStore & EnvironmentStore;
import type { ItemTracker } from "../source/types";
import type { GitOps } from "../workspace/git";
import type { WorkspaceLifecycleManager } from "../workspace/lifecycle";
import type { RuntimeDeliveryState, ScopedMcpFactory } from "../app/runtime";
import type { ExecutionBackend } from "../execution/types";
import type { Harness } from "../harness/types";
import type { CiProvider } from "../app/ci-provider";
import type { ImageRegistry, PackageRegistry } from "../registry/types";
import type { AgentActor } from "./agent-support";

/** What the gates tell when tests are found flaky: the filing of repair issues (and of new evidence on them) for these tests. */
export interface FlakyIssueFiling {
  /** Files or updates the repair issues of the flaky tests with these keys in the repository. Idempotent: the same call twice changes nothing more. */
  file(repositoryId: string, testKeys: readonly string[]): Promise<void>;
}

export interface TaskDeps {
  store: TaskStore;
  config: ConveyorConfig;
  /** The item source ports the item group uses. */
  items: ItemTracker;
  repository: { id: string; address: string; folder: string; baseBranch: string };
  issueId: string;
  sourceGuidance: string;
  /** The git operations the workspace group uses. */
  git: GitOps;
  /** Creates and removes worktrees. */
  workspaces: WorkspaceLifecycleManager;
  /** The repository's code host (the change group); null when none is configured. */
  codeHost?: CodeHost | null;
  /** Package registries by plugin type (the release group). */
  packageRegistries?: Record<string, PackageRegistry>;
  /** Image registries by the host an image reference names (the release group). */
  imageRegistries?: Record<string, ImageRegistry>;
  /** The CI provider (the ci group); resolved lazily so repositories with CI disabled never need one. */
  ci?: {
    provider: () => CiProvider;
    /** Advisory mode: starts the durable watch for a head (absent when no watch store is wired). */
    watchAdvisory?: (input: { itemId: string; headSha: string; stage: string; changeId: string; changeUrl: string }) => void | Promise<void>;
  };
  /** Posts a conversation message for a stage (the CI start announcement). */
  notify?: (message: string, stageId: string) => void | Promise<void>;
  /** The flaky tests the script group compares and records into; absent: script steps are not watched for flaky tests. */
  flakyTests?: FlakyTests;
  /** Files repair issues for flaky tests (the ci and script groups); absent: nothing is filed. */
  flakyIssues?: FlakyIssueFiling;
  /** The wall clock; tests inject a fake. */
  clock?: () => Date;
  /** Interrupts a running script (the script group passes it to the process). */
  signal?: AbortSignal;
  /** Where script steps and agent runs start their processes; absent: on this host. */
  execution?: ExecutionBackend;
  /** Lets a job that first uses an environment wait for its bounded check (the script and agent groups). */
  environment?: { settled(repositoryId: string, environment: "agent" | "script"): Promise<void> };
  /** Which harness logins are failing (the agent group); absent: none is known to. */
  harnessLogin?: {
    /** Whether no run may start on this harness type now. */
    unavailable(type: string): boolean;
    /** Whether the type's login really fails: false when the harness can be asked and answers that it works (the run failed for another reason). */
    confirmed?(type: string): Promise<boolean>;
    /** A run on the type failed on its login; `waitingItem` is the item that waits for it, null when the item runs elsewhere. */
    failed(type: string, waitingItem: string | null): void;
    /** A run on the type worked. */
    recovered(type: string): void;
    /** The item no longer waits for a harness login. */
    release(itemId: string): void;
  };
  /** Leases the run-scoped MCP endpoint an agent talks to (the agent group). */
  mcp?: ScopedMcpFactory;
  /** Agent harnesses by runner type (the agent group). */
  harnesses?: Record<string, Harness>;
  /** The delivery state handed to a run's MCP context. */
  delivery?: () => Promise<RuntimeDeliveryState>;
  /** Drops the cached reads of the item's change request, if it has one (after a push GitHub did not announce). */
  forgetChange?: () => void;
  /** Set for agent tool calls: the run the call belongs to and who is calling. */
  run?: { id: string; actor: AgentActor | null };
  /**
   * Narrow system-level operations made available only to an active steering run.  Item-scoped
   * agents never receive this facade; the dispatcher also rejects these tools for item grants.
   */
  operator?: {
    /** True only for a cadence-triggered Operator run. */
    scheduled?: boolean;
    /** Set only for a stop-explanation Operator run: the one item and stop it was started for. */
    stopExplanation?: { itemId: string; stopId: string };
    board: () => unknown;
    findItem: (reference: string) => unknown;
    itemHistory: (input: {
      itemId: string;
      beforeRunId?: string;
      eventRunId?: string;
      beforeEventSequence?: number;
      runLimit: number;
      eventLimit: number;
    }) => unknown | Promise<unknown>;
    retry: (itemId: string, note: string) => Promise<{ status: "started" | "queued"; stageId: string }>;
    scheduledRetry?: (itemId: string, note: string, evidence: string, observation?: { kind: string; reference?: string | undefined }) => Promise<{ status: "started" | "queued"; stageId: string }>;
    /** Answers an open question: from a quote (`evidence`), or, where the owner allowed it, with one of its options and a `reason`. */
    answerQuestion?: (questionId: string, answer: string, proof: { evidence: string } | { reason: string }) => Promise<void>;
    /** Set only where the owner let the Operator decide for them (`web.steering.recovery.decide`): what it may do. */
    decide?: {
      handQuestionToOwner: (input: { questionId: string; category: string; recommended: string; reason: string }) => Promise<{ status: string }>;
      approveDependencyUpdate: (input: { itemId: string; headSha: string; reason: string }) => Promise<{ status: string; reason: string }>;
    };
    /** Set only for an owner-started or scheduled-check steering run: reading and grouping the open questions and stops that share a cause. */
    groups?: {
      openCauses: () => unknown;
      group: (input: { cause: string; itemIds: string[]; groupId?: string | undefined }) => unknown;
    };
    scheduledOutcome?: (itemId: string, reason: string) => void;
    moveBacklog: (input: { itemId: string; position: "up" | "down" | "before" | "end"; beforeItemId?: string }) => unknown;
    /** Set only for an autonomous stop-recovery run: its scoped recovery actions. */
    recovery?: {
      getFailureLog: (input: { itemId: string; checkName?: string | undefined; stepId?: string | undefined; headSha?: string | undefined; checkRunId?: string | undefined; job?: string | undefined; find?: string | undefined }) => Promise<
        { status: "available"; complete: boolean; content: string; source: string } | { status: "unavailable"; reason: string }>;
      requestCiRerun: (input: { itemId: string; checkName: string; headSha: string }) => Promise<{ status: string; reason?: string }>;
      requestDeployRerun: (input: { itemId: string; deployRunId: string }) => Promise<{ status: string; reason?: string }>;
      startCheck: (input: { itemId: string; checkName: string; headSha: string }) => Promise<{ status: string }>;
      updateBranch: (input: { itemId: string; headSha: string }) => Promise<{ status: string; stageId: string }>;
      requestReview: (input: { itemId: string; headSha: string }) => Promise<{ status: string; stageId: string }>;
      returnToStage: (input: { itemId: string; stage: string; evidence: string; note?: string | undefined; observation?: { kind: string; reference?: string | undefined } | undefined; diagnosis?: { cause: string; certainty: "confirmed" | "suspicion"; where: string } | undefined }) => Promise<{ status: "started" | "queued"; stageId: string }>;
      trackExternalCause: (input: { itemId: string; kind: string; fingerprint: string; evidence: string; observation?: { kind: string; reference?: string | undefined } | undefined; title?: string | undefined }) => Promise<{ status: string; issueNumber: number; url: string }>;
      handOver: (input: { itemId: string; reason: string; choices?: string | undefined }) => Promise<{ status: string; stopId: string }>;
    };
  };
}
