// The store's data domains. Each port is the part of ConveyorStore one domain owns, so a consumer
// can take only the ports it uses (interface segregation); one ConveyorStore implements them all.

import type { ConveyorStore } from "./store";

/** Repositories, their pauses and trust, issues, relationships, enrollments, workspaces, pull requests, the queue and purges. */
export type ItemStore = Pick<ConveyorStore,
  | "recordConfigSnapshot"
  | "listRepositories" | "upsertRepository" | "removeRepositoriesExcept"
  | "setRepositoryTrustStatus" | "repositoryTrustStatus"
  | "repositoryPause" | "pauseRepository" | "resumeRepository" | "listPendingPauseRelabels" | "completePauseRelabel"
  | "upsertIssue" | "setIssueMetadata" | "setIssueProjection" | "getIssue" | "getIssueByNumber" | "insertPlaceholderIssue"
  | "listIssues" | "listSchedulableIssues" | "listIssuesAtStageStatus" | "listInFlightCandidates" | "listLiveIssues" | "getParentIssue" | "newestSourceUpdatedAt"
  | "listCurrentIssues" | "listRecoveryCandidates" | "listRecentActivity" | "countFinishedIssues"
  | "listFinishedIssues" | "listBoardIssues" | "countDoneIssuesByRepository" | "projectedStateOf" | "listIssuesWithSkippedReviews"
  | "replaceRelationships" | "listDependencies" | "listDependents" | "listChildren"
  | "activateEnrollment" | "getActiveEnrollment" | "getEnrollment" | "endActiveEnrollment"
  | "recordWorkspace" | "getActiveWorkspace" | "listActiveWorkspaces" | "markWorkspaceRemoved"
  | "upsertPullRequest" | "getCurrentPullRequest" | "findIssueIdsByPullRequest" | "hasMergedPullRequest"
  | "promoteIssue" | "unpromoteIssue" | "promotionOf" | "listPromotions"
  | "setQueueRank" | "nextQueueRank" | "moveQueueIssue" | "moveQueueIssueBefore"
  | "beginPurge" | "isPurging" | "listPendingPurges" | "listRunIdsForIssue" | "listUnremovedWorkspaces" | "finishPurge"
>;

/** Stage states and transitions, the journey, source mutations and the execution journal (context, cursors, waits). */
export type JournalStore = Pick<ConveyorStore,
  | "executions"
  | "setStageState" | "claimStageExecution" | "releaseFencedStageExecution" | "getStageState" | "listStageStates"
  | "recordJourneyEvent" | "currentStopId" | "openStopId" | "recordRequeue" | "stopExplanations" | "stopCause" | "correctStopCause" | "lastConveyorLabelWrite" | "recordWorkflowLabelsEdited"
  | "beginStageTransition" | "beginStageTransitionWithMutation" | "completeStageTransition" | "failStageTransition"
  | "listStageTransitions" | "listPendingStageTransitions"
  | "beginSourceMutation" | "completeSourceMutation" | "failSourceMutation"
  | "getSourceMutation" | "getSourceMutationByKey" | "getLatestSourceMutationByKeyPrefix" | "listUnfinishedSourceMutationsByKeyPrefix"
>;

/** What gates read: findings, criterion approvals and test evidence, review threads, todos, release lookups, indicators, manual gates and advisory CI. */
export type EvidenceStore = Pick<ConveyorStore,
  | "findings" | "criterionApprovals" | "reviewBaselines" | "stageEntryBaselines" | "reviewThreads" | "reviewRounds" | "todos" | "notes" | "gateEvaluations" | "releaseLookups" | "manualGates" | "operatorDecisions" | "advisoryWatchStore"
  | "flakyTests" | "criterionTestEvidence" | "replaceCriterionTestEvidence" | "refreshCriterionTestEvidence"
  | "saveIndicator" | "listIndicators" | "clearIndicator" | "findIssueIdsByIndicatorHead"
>;

/** The append-only event log. */
export type EventStore = Pick<ConveyorStore, "events">;

/** Runs, their events (transcripts, tool calls) and their usage and cost. */
export type RunLogStore = Pick<ConveyorStore,
  | "createRun" | "recoverInterruptedExecutions" | "nextRunAttempt" | "finishRun" | "getRun"
  | "recordTerminalHomeReclamationFailure" | "clearTerminalHomeReclamationFailure"
  | "listRunsForStage" | "listRunsForExecution" | "listActiveIssueRuns" | "listIssueRuns" | "listIssueRunsPage" | "listIssueActivityPage" | "stepExecutions" | "listRunsByKind"
  | "listRetiredRuns" | "latestRunSummary" | "costSummary" | "costSummaryByStage"
  | "appendRunEvent" | "listHarnessRunEvents" | "listRunEvents" | "deleteRunEvents" | "listIssueRunEventsAfter" | "listRunEventsPage"
>;

/** Agent questions, their answers and the item conversation. */
export type ConversationStore = Pick<ConveyorStore,
  | "openQuestion" | "answerQuestion" | "recordQuestionAnswer" | "recordQuestionAnswerWithConversation" | "completeQuestionAnswer"
  | "getQuestion" | "getQuestionForRun" | "listOpenQuestions" | "getOpenQuestionForIssue" | "operatorGroups" | "listAnsweredQuestionsForStage" | "hasQuestionForIssue"
  | "appendConversationMessage" | "latestConversationMessageIds" | "listConversationMessages"
>;

/** Conveyor's stored copy of GitHub reads, and the retention of what only finished work owns. */
export type MirrorStore = Pick<ConveyorStore, "githubMirror" | "countGithubMirrorBefore" | "pruneGithubMirrorBatch">;

/** Stored webhook deliveries. */
export type DeliveryLogStore = Pick<ConveyorStore,
  "recordSourceEvent" | "sourceEvent" | "hasSourceEvent" | "countSourceEventsBefore" | "pruneSourceEventsBatch"
>;

/** Execution context history, for retention. */
export type ContextHistoryStore = Pick<ConveyorStore, "executions">;

/** Dashboard accounts, push notifications and operator MCP tokens. */
export type AccountStore = Pick<ConveyorStore,
  | "dashboardAccounts" | "dashboardAccountById" | "dashboardAccountByUsername"
  | "seedDashboardSuperuser" | "createDashboardUser" | "changeDashboardPassword" | "changeDashboardAvatar" | "deleteDashboardAccount"
  | "getPushPreferences" | "setPushPreferences" | "putPushSubscription" | "deletePushSubscription" | "deletePushSubscriptions"
  | "listPushSubscriptions" | "recordPushEvent" | "releaseWithheldStoppedNotifications" | "dropWithheldStoppedNotifications" | "withholdStoppedNotifications" | "pendingPushEvents" | "pushEventText" | "reportOperatorSetupFailure" | "reportHarnessLoginFailure" | "pushEventSubscriptions" | "claimPushDelivery"
  | "createOperatorMcpToken" | "listOperatorMcpTokens" | "revokeOperatorMcpToken" | "operatorMcpTokenIsActive"
>;

/** Autonomous recovery of completed stops: who owns a stop, the attempts made against a cause, and tracking issues by cause. */
export type RecoveryStore = Pick<ConveyorStore,
  | "recoveryStop" | "claimRecoveryStop" | "assignRecoveryRun" | "closeRecoveryStop"
  | "recordRecoveryAttempt" | "discardRecoveryAttempt" | "recoveryAttemptCount" | "listRecoveryAttempts" | "resolveRecoveryAttempts"
  | "recoveryCause" | "claimRecoveryCause" | "completeRecoveryCause" | "linkRecoveryCauseItem"
>;

/** The workers of this installation and the jobs they hold. */
export type WorkerStore = Pick<ConveyorStore, "workers">;

/** Checks of repositories' working environments and their problems. */
export type EnvironmentStore = Pick<ConveyorStore, "environmentChecks">;

/** The read-only report queries. */
export type ReportStore = Pick<ConveyorStore, "reports">;

/** The database itself: transactions, its file, backups, schema and the dashboard revision. */
export type DatabaseStore = Pick<ConveyorStore,
  "close" | "transaction" | "filename" | "backupTo" | "sqlite" | "pragma" | "schemaVersion" | "dashboardRevision"
>;
