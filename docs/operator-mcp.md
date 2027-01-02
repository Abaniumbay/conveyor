# Operator MCP endpoint

The running service exposes an MCP server for operators at `/operator-mcp` on the dashboard address
(streamable HTTP, stateless). It is separate from the per-run MCP server agents use
(`/internal/mcp`), which stays unreachable from this endpoint and the other way round. No dashboard
or control API route dispatches an operator tool.

## Tokens

Every request needs `Authorization: Bearer <token>`. A missing, unknown, malformed or revoked token
gets `401` and runs no tool.

```sh
conveyor mcp token create laptop    # prints the token once; only its SHA-256 hash is stored
conveyor mcp token list             # name, id, creation time, revoked state; never a token value
conveyor mcp token revoke <id>      # the token's next request fails with 401
```

The commands read and write the database directly, so they work whether or not the service is
running. Put the dashboard behind HTTPS before sending a token over a network.

## Tools

| Tool | Description |
| --- | --- |
| `conveyor_status` | The service status, as `conveyor status` reports it. |
| `item_retry` | Retry a blocked or failed item's stopped stage. Input: `item`, optional `note` for the agent. |
| `item_steer` | Send a steering message to the agent running on an item. Input: `item`, `message`. Fails, sending nothing, when no agent is running on it (an idle item or a script stage). |
| `item_pause` | Pause an item by adding the `conveyor:paused` label: its running agent is stopped and nothing new starts; its labels, stage, worktree and history are kept. Input: `item`. |
| `item_resume` | Resume a paused item by removing the `conveyor:paused` label. Input: `item`. |
| `question_answer` | Answer an item's open question. Input: `questionId`, `answer`. |
| `list_repositories` | The onboarded repositories. |
| `list_items` | Items with number, title, stage, state and dependencies; optional `repository` filter. |
| `get_item` | One item's details: labels, parent, children, dependencies and criteria. |
| `get_conversation` | An item's shared conversation messages. |
| `get_change_status` | An item's change request, pull request and recorded CI checks. |
| `get_questions_and_runs` | An item's pending questions and run history. |

`item` is `<repository>:<number>` (or `<repository>#<number>`), for example `my-repo:42`. An unknown or
item that left Conveyor is a tool error naming it (`Unknown item: …`). These tools issue the same commands as
the dashboard, through the command bus; they are available only here, not in the REST or control API.

Item tools take `repository` (id or `owner/name`) and `number`. An unknown repository or item is a
tool error naming it.

## Adding a tool

A tool module under `src/operator-mcp/tools/` exports `{ name, description, inputSchema, handler }`
(use `defineOperatorTool`) and is registered with one line in `src/operator-mcp/registry.ts`. The
handler receives `{ input, facade }`: read service state through `facade` and make every change with
`facade.dispatch`, which goes through the command bus. A handler never sees an HTTP request.

## Stop explanation

A stop-explanation Operator run records a structured explanation of one item's current stop with the task
`operator.recordStopExplanation`. The tool is granted only to a run started for exactly that item and stop: a call
naming another item or another stop is refused. An explanation has five parts: what happened, the cause with its
certainty (`certain`, `likely` or `unknown`), what the stop holds up, who has to act, and two to four options with
exactly one recommended (with its reason) and a cost or risk on each. An option is `retry-now`, `retry-later`
(`delayMinutes` 1 to 1440), `return` (an earlier stage than the stopped one), `pause`, or one of four steps Conveyor verifies
and carries out itself: `rerun-deploy`, `start-check` (with `checkName`), `update-branch` or `re-review`. Conveyor writes what each option
does; the Operator cannot add an effect. Finding ids, criterion numbers, commit hashes and task names it cites must
exist, and a stop that repeats the previous one (same stage, same change, already retried) may not recommend a plain
retry. The record is advice only: it never changes the item's stage, state, labels or recorded stop reason. It is kept per
stop and shown only while that stop is the item's current one. Recording appends `item.stopExplanationRecorded`, which
carries the stop id and never the text. When no explanation was recorded, the dashboard, the status comment, the
terminal and the push notification show a fixed fallback: Conveyor's own sentence for the state, with the options Retry
now and Pause.

### Choosing an option

The owner picks an option on the dashboard, with `conveyor item choose <item> <option>`, or answers in their own words
with `conveyor item answer <item> <text>`. Both go through the retry and pause paths that already exist (`item.choose`
and `item.answer` are commands for a superuser). The option ids belong to the stop, so a choice made after the item moved
on is refused. A `retry-later` choice is stored in SQLite with its stop and its time, survives a restart, and does nothing
when the item was retried, paused or moved on before its time. The agent that runs again receives the option's text and the
owner's note as a message in the item's conversation, attributed to the person who chose.

### Correcting a stop's cause

Every stop is recorded with one cause from a fixed list: Environment, Usage limit or login, CI failure, Flaky test, Deploy, Return limit, Missing evidence, Dependency, Needs a decision or Other. Conveyor never gives a stop the cause Deploy itself; only a person (dashboard correction) or the Operator sets it. The same stop-explanation run may correct the cause of its own stop with `operator.correctStopCause` (`itemId`, `stopId`, `cause`). Like `operator.recordStopExplanation`, it is granted only to a run started for exactly that item and stop; another item, another stop or a cause outside the list is refused. It changes the recorded cause only (never the item's stage, state, labels or stop reason) and appends `stop.causeCorrected` (the stop id and the cause) when the cause changes; repeating the current cause records nothing.

### Every stop starts an explanation run

When an item stops and a steering agent is configured, Conveyor starts one Operator run for that stop; with no steering agent nothing starts. The run goes through the harness port of the agent's runner, so it works with Codex and Claude Code alike, as do recovery, the scheduled check and an owner's request. A Claude Code run reaches Conveyor's tools through the namespace's route to the service's MCP socket, whatever a repository's `agentEgress.allowLoopbackMcp` says. A runner whose harness cannot run the Operator (Pi) is reported by `conveyor doctor` (`Operator` check) and by the dashboard's Operator panel. Its grant is exactly the read-only tools `operator.getBoard`, `operator.findItem` and `operator.getItemHistory` plus the two scoped recording tools `operator.recordStopExplanation` and `operator.correctStopCause`; the control tools are never granted. It never retries or answers anything; the correction changes only the stop cause, and it never changes the item's stage, state, labels or stop reason.

A run that fails, times out (ten minutes by default), cannot start for lack of a usable runner, or ends without recording an explanation leaves no explanation. The reason is appended to the run as an `operator.stopSummaryFailed` event (`issueId`, `stopId`, `kind` of `failed` or `timeout`, `reason`); the run is not retried.

## Stop recovery

With `web.steering.recovery.enabled`, a completed stop first goes to a recovery run of the Operator (see `docs/configuration.md`). The run is bound to one item and one stop. Its grant is exactly: `operator.getItemHistory`, `operator.getFailureLog`, `operator.requestCiRerun`, `operator.requestDeployRerun`, `operator.startCheck`, `operator.updateBranch`, `operator.requestReview`, `operator.retryStoppedItem`, `operator.returnToStage`, `operator.answerItemQuestion`, `operator.trackExternalCause`, `operator.reportStoppedItemOutcome` and `operator.handOver`. Four steps are added to these, each checked by Conveyor with the code host or the CI provider and never from the Operator's own text, and each carried out at most once per stop for the same target (a run, a check on a head, a branch head or a reviewed head): `operator.requestDeployRerun` reruns the failed jobs of a failed deployment run of the deploy check's `workflow` on the item's merge commit, or on a later base-branch commit the code host reports contains it; `operator.startCheck` starts a required check that has no run on the current head, through a trigger the CI provider's configuration already has; `operator.updateBranch` updates a branch the code host reports behind its base and free of conflicts, and the item goes back to its review stage so CI and review run on the new head; `operator.requestReview` sends the item back to its review stage when the code host reports a head that differs from the commit its review passed for. A commit `status` deploy check cannot be rerun and keeps its route, and a conflict is never resolved by recovery. A step whose result fails is not repeated: a failed required check on the current head keeps the return to implementation, and otherwise the stop goes to the owner with every step tried. The Operator may rerun a failed deployment and nothing more: it cannot merge, start a new deployment, change configuration or dismiss a finding. It is never granted a tool that merges, starts a deployment, changes configuration, closes or pauses an item, approves a criterion or dismisses a finding.

- `operator.getFailureLog` returns the complete log of a failed check of the current head (a provider's `fullLog`) or of the failed script step of the stopped attempt, or `{ status: "unavailable", reason }`. A request for another item, head or run is refused. With `job` (the URL or id of a CI job or run of the item's repository, whichever pull request or commit it belongs to) it reads that job at the attempt the link names, or the failed jobs of a run (or the one named by `checkName`), with each job's attempt, commit and result; `find` returns the lines around a text. A job or run of another repository is refused with `{ status: "unavailable", reason }` naming the item's repository, and nothing of it is read. Read a linked log before you decide on a cause.
- `operator.requestCiRerun` (`itemId`, `checkName`, `headSha`) reruns one rerunnable required check of the current head. A pending rerun never authorizes a retry; when every required check of the head is green, Conveyor itself resumes the item. A rerun the provider refuses permanently is stated in the hand-over; a deferred one may be asked again.
- `operator.requestDeployRerun` (`itemId`, `deployRunId`) reruns the failed jobs of one failed run; it is refused, sending nothing, when the run is of another repository, workflow or commit, has not failed, was already rerun for this stop, or the deploy check names a commit `status`. Called with only the item, `operator.getFailureLog` returns the logs of the failed jobs of the failed deployment run, each with its job, attempt, commit and result. The stop stays under recovery until the rerun's result is visible: a success resumes the item, a second failure hands the stop over.
- `operator.startCheck` (`itemId`, `checkName`, `headSha`) starts one required check through the provider's trigger; it is refused when the check already ran or is running on that head, is not required, or no trigger names it.
- `operator.updateBranch` (`itemId`, `headSha`) and `operator.requestReview` (`itemId`, `headSha`) each name the head they expect; a stale head, a conflict, a branch that is not behind, a head equal to the reviewed commit or an item with no passed review is refused and changes nothing.
- A recommended option of a stop explanation whose kind is `rerun-deploy`, `start-check` (with `checkName`), `update-branch` or `re-review` is carried out by Conveyor itself under the same verification, fences and limit while `web.steering.recovery.enabled` is on; a refused or already tried step leaves the choice with the owner and says why. Without recovery such an option waits for the owner's choice.
- `operator.retryStoppedItem` takes `evidence` and an optional `observation` (`dependency-merged`, `usage-limit-cleared`, `worker-available`, `base-moved` or `ci-green`, each with an optional `reference`). Conveyor checks the observation against current state; text quoted from the source or a person's message recorded after the stop is also evidence. An assertion alone is refused. The resumed agent receives a note naming the verified change and the failing test the log names.
- `operator.returnToStage` returns the item to an earlier configured stage through the ordinary retry transition, with the same evidence rules.
  A failed required check on the current head is itself evidence for `operator.returnToStage` to an implementation stage, with no person's message: the call passes `observation` `ci-failed` with the current head and a diagnosis of the cause, whether it is confirmed or a suspicion, and where to look; Conveyor verifies with the CI provider that a required check finished and failed on that head, and the implementation run receives every failed required check with its link and the diagnosis. A failure that only known flaky tests explain, a check that never started and a check that is still running are no reason for it and keep their routes (a rerun, an external cause or a hand-over). An item gets at most two returns for the same failing test, or for the same check when its log names no test, counted across stops and heads; a third is refused and the stop goes to the owner with the earlier returns listed.
- `operator.trackExternalCause` files one tracking issue per verified cause (in `trackingRepository`, default the item's repository) and links each affected item to it.
- `operator.handOver` hands the stop to the owner with the reason and the choices.

Required checks are those of the ordinary CI gate (`ci.ignoreChecks` of the repository excluded). A rerun the provider accepted keeps the stop under recovery until its own result is visible (see `web.steering.recovery.window`); another check still queued does not. Failure logs are those of the stop's own head and failed step. Every action, `operator.handOver` and `operator.reportStoppedItemOutcome` included, is fenced by the stop and the stage epoch, refused while the item or its repository is paused or a person is handling the item, and recorded in the item's history and shared conversation with its evidence. Each cause is attempted at most twice per item; the second failure, an action only a person can take, or a run that stays unavailable past the window hands the stop to the owner, whose stopped notification was withheld meanwhile. A superseded stop's run cannot hand over.

## Grouping questions and stops with one cause

When many items ask the same question or stop for the same reason (one public README that no agent can read, for example), the owner should answer or retry once, not once per item. An owner-started steering run and a scheduled check may read and group them; no setting is needed, because grouping changes nothing about an item.

- `operator.getOpenCauses` reads the open questions and stops of every configured repository: for a stop its recorded cause and reason, for a question its prompt, reason and options, and the group an item is already in. It changes nothing.
- `operator.groupByCause` takes a `cause` you name in plain words and the `itemIds`, which may belong to different repositories, and puts their open questions and stops into one group. With `groupId` it adds items to an existing group. The call is refused as a whole, naming the first item, when an item has no open question or stop, is paused, is in a paused repository, is being handled by a person, is not on the board or is already in another group; nothing is grouped then. An item is in at most one group, and it leaves the group when its question is answered or its stop ends.

Recovery, gate-approval and stop-explanation runs are bound to one item and are never granted these tools; a call from such a run is refused. Answering and retrying a group are the owner's commands on the dashboard, never Operator tools (see [the dashboard](dashboard.md)). A question or stop that joins a group sends the owner no notification of its own when the group's first notification was already sent or is waiting to be sent; when no notification of the group was ever announced, the joining item keeps its own, so no stop the owner was never told about is hidden.

## Deciding for the owner

With `web.steering.recovery.decide` (see [docs/configuration.md](configuration.md#deciding-for-the-owner); everything is off by default: `questions: false`, `dependencyUpdates: none`), the Operator may decide some things for the owner. Conveyor checks every limit itself, from the code host, the package registry and the CI provider, and nothing the Operator writes (a reason, a quote, a claimed version) counts as evidence.

- `operator.answerItemQuestion` takes either `evidence` (a quote of current source text or a recorded message, as before) or, with `decide.questions: true`, a `reason` and one of the question's options as `answer`. An option answer is refused, leaving the question open, when the choice is not an option, the reason is empty, the question is no longer open or the item's author has no write access. It is recorded as the Operator's answer with its reason, never as a person's.
- `operator.handQuestionToOwner` (`questionId`, `category`, `recommended`, `reason`) hands a question over as the owner's. `category` is one of `deleting data`, `spending money`, `secrets and access`, `changing what a feature does for its users`, `a major dependency update` and `a criterion marked [Manual]`; `recommended` is one of the options. The question stays open and the owner sees both with it.
- `operator.approveDependencyUpdate` (`itemId`, `headSha`, `reason`) approves the head a waiting `change.protectedPathsApproved` gate waits on, in a run Conveyor starts for that gate once per head when `dependencyUpdates` is `patch` or `minor`. Conveyor approves only the waiting head, and only when it verified from that head's change that every matched protected path is a supported manifest or lock file, no direct dependency was added, every version change is within the limit (`dependencyUpdates`) and at least `minPackageAge` old, and every required check is green. A refusal (a major update, an added dependency, a young version, an unparseable file, a red check, a head that changed) is recorded in the item's conversation with its reason and the gate keeps waiting for the owner. The approval is recorded as the Operator's, with its reason.

The owner's list of these decisions is on the dashboard (the Operator panel, "Decided for you"). Its commands are `decision.change` (another option for an answered question) and `decision.withdraw` (take back an approval); both need a superuser and are refused for a merged item.

