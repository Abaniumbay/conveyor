# Conveyor v0.1 — Product and Engineering Specification

Status: Draft for review  
Runtime: Bun + TypeScript  
Primary source adapter: GitHub  
Persistence: SQLite + filesystem logs

Execution model: every stage is an optional configured entry approval, `actions`, then a deterministic `exit-gate` (GitHub issue #19). The earlier `run` / `enterCheck` / `exitCheck` stage shape with AI verifier agents is **legacy**: deprecated but still supported through a compatibility compiler. Text that applies only to it is marked *Legacy*.

## 1. Purpose

Conveyor is a lightweight, always-on handoff engine for delivering software from issues.

The user is the product owner and tester. They create and refine work through issues, answer occasional questions, and may steer a run. After refinement, Conveyor should normally take an issue through implementation, review, merge, deployment, and verification without human involvement.

Conveyor is not a second issue tracker and not a general workflow platform. The configured issue source remains authoritative; GitHub is the only source implemented in v0.1. The web UI is a reliable operational projection that explains what is running, what is waiting, why something is blocked, what it cost, and what needs human attention.

## 2. Non-negotiable rules

1. Source issue state, content, labels, hierarchy, dependencies, changes, and checks are authoritative. In v0.1, that source is GitHub.
2. Conveyor never changes an ordinary existing issue's open/closed state. The sole exception is closing an active roll-up parent with GitHub's `completed` reason after every descendant satisfies the roll-up completion rule. It may otherwise create refined child issues, edit managed body sections, add comments, and manage labels.
3. A Conveyor-created PR may close an issue through GitHub's normal closing-reference behavior.
4. An ordinary issue that completed the configured pipeline receives `conveyor:done`. If it remains open, it also receives `conveyor:closable`.
5. When all descendants are satisfied, an active open parent becomes done and Conveyor closes it with GitHub's `completed` reason in the same reconciliation. It is never closed before then, when paused, or when already closed.
6. The engine contains no hardcoded delivery stages. Stages, task chains, agents, scripts, retry limits, labels, and status presentation come from configuration.
7. Source mutations made by agents go through Conveyor's MCP tools. Agents do not call the issue source directly.
8. No container-per-issue isolation is used. Code work happens only in Git worktrees; the repository's primary checkout is never modified.
9. Completed task executions are durable journal records. A process failure never repeats a completed action; an interrupted action is reconciled (observe external state, do only the missing work). Only an explicitly configured `onFail` route (`retry` or `return`) may reopen a producer stage.
10. Cost is observed and reported, never used to enforce a budget or stop work.
11. Review agents do not change code. They record criterion approvals and review findings, and the deterministic gate returns actionable feedback to the implementation agent.
12. Requirement changes do not interrupt an active run. A later review/check evaluates the latest issue state and sends outdated work back for correction.

## 3. Product boundary

### Included in v0.1

- One Bun service containing the web server, webhook receiver, reconciler, scheduler, process supervisor, MCP server, and SQLite access.
- GitHub issue source adapter.
- Codex CLI agent runner.
- Generic JSON-returning process runner; bundled examples and checks use TypeScript.
- Configurable sequential pipelines whose stages are task chains: `actions` followed by a non-empty deterministic `exit-gate`.
- A task registry that serves both the stage executor and the agent MCP surface.
- Durable retries, waiting, questions, costs, logs, worktrees, hierarchy, and dependencies.
- Minimal authenticated web UI with live status, backlog ordering, questions, steering, history, and costs.
- Automatic PR creation and squash merge when the configured pipeline permits it.
- Repository-specific script or agent stages for testing, deployment, and verification.

### Explicitly excluded from v0.1

- A general DAG workflow engine.
- Multiple web users, roles, password management, or external identity providers.
- Container or VM isolation.
- A built-in code editor or full GitHub replacement.
- Claude and OpenCode harness implementations. The harness interface is defined, but Codex is the only built-in agent harness.
- GitLab or other item, code or CI provider implementations. The provider roles are defined, but GitHub (and GitHub Actions for CI) is the only built-in implementation.
- Config hot reload.
- Automatic rollback or repair after a change has merged.
- Automatic closing of issues.
- Cost limits, approval budgets, or cost-aware scheduling.

## 4. Architecture

Conveyor runs as one systemd-managed Bun process. It uses:

- `Bun.serve` for HTTP, webhooks, the UI, and server-sent events.
- `bun:sqlite` in WAL mode for durable operational state.
- Bun subprocesses for scripts and CLI harnesses.
- Server-rendered HTML with small, dependency-free browser JavaScript. No SPA framework is required.
- A per-run, context-scoped MCP connection for agents.
- Plain files for full stdout/stderr logs and retained artifacts.

SQLite is an operational journal and projection, not the issue source of truth. It stores scheduling order, leases, attempts, events, questions, costs, source cursors, cached source data, and the durable execution state of task chains (item contexts and history, task executions, stage cursors and epochs). Reconciliation must be capable of rebuilding the source projection.

Unauthenticated `GET /health/live` reports `{ "status": "live", "version", "commit" }` for
process supervision. Unauthenticated `GET /version` reports `{ "service": "conveyor", "version",
"commit", "builtAt" }` from the running build; source checkouts report `"development"` and `null`
for the latter two fields. Readiness and diagnostic endpoints are authenticated and report process,
database, scheduler, disk, webhook, and last-reconciliation health without exposing issue content or
secrets. The UI shows degraded repositories without stopping healthy repositories.

## 5. Plugin contracts

The core orchestrator knows only these roles:

### Providers by role

Each repository selects, by configuration, one provider per role. GitHub is the only implementation; the seams are real.

- **Items** (issue tracker): provides repositories, items, labels, comments, managed body sections, parent/child relationships, dependencies, webhooks, and reconciliation.
- **Code**: branches, change requests (pull requests), native review, mergeability, and merge.
- **CI**: discovers whether CI is defined for a change head, starts label-triggered runs, lists runs and reads logs.

The GitHub item provider uses the configured `gh` authentication for v0.1. On repository onboarding it creates missing configured Conveyor/project labels, validates the existing checkout, and installs or validates the repository webhook. Missing permissions put the repository into a visible misconfigured state and prevent scheduling; webhook failure may fall back to reconciliation when API read access still works.

### Harness

Starts, observes, interrupts, and reports a unit of agent or process execution. V0.1 supplies:

- `codex`: an agent harness using Codex CLI in non-interactive mode. It advertises a `sessionResume` capability, so an agent that asked a question can continue its session with the answer.
- `claude-code`: an agent harness using the Claude Code CLI (`claude -p`), with `sessionResume`. Its input and cached usage is summed over the run's `assistant` model messages (each message id counted once; input counts cache creation and reads); a stream with no message usage records the `result` figure. Its output tokens and its cost (`total_cost_usd`, recorded as a `reported` estimate at API prices, not what a subscription pays) come from the final `result` event, whatever the run's outcome. A run with no final event (interrupted, crashed, timed out) records the message sums, marks the output count not exact (`usage_cost_entries.output_exact` 0, as for every row recorded before migration 85) and has no price (`unavailable`).
- `pi`: an agent harness using the pi coding agent (`@earendil-works/pi-coding-agent`) in JSON mode, with `sessionResume` (`--session`). It runs `agent.run` agents only, also in a repository with `agentEgress`.
- `json-process`: a generic command runner whose stdout is one validated JSON result, used by `script.run`.

Each agent harness is a plugin (`src/plugins/<harness>/`) that implements the `Harness` port (`src/harness/types.ts`) and declares a `HarnessProfile`, which tells the core how to prepare its runs (sandbox mode and approvals, optional shell, config directory, whether it can enforce `agentEgress`, the lines it adds to an agent's tool guidance) without branching on the runner type; the plugin picks its own launch and environment from the shared isolation code. The plugin also validates the harness keys of a harness entry's and an agent's `settings` (Codex: extra `-c key=value` settings; an agent inherits its harness entry's, its own winning; `harnessSettings` and `codexConfig` are deprecated names for an agent's); a harness without a settings schema refuses any key besides `environment`. Legacy stage producers, legacy verifier checks and the Operator run only on a harness that offers them (today Codex); on any other the core refuses them with a message naming the harness. A run receives its runner as the plugin's schema completed it, so a harness reads its own runner settings (pi: `provider`, the deprecated `credentialVariables`). A repository that declares `agentEgress` refuses, when the configuration loads, every agent its stages run (`agent.run` agents and fallbacks after the repository's task overrides, legacy stage agents and verifiers; skipped stages run none) whose harness cannot enforce it (today pi), naming the agent; the pi runner also refuses such a run before starting pi.

pi has no structured-output option: its run appends the producer result schema to pi's system prompt and requires the final assistant message to be exactly that JSON object (one surrounding ```json fence is tolerated). A missing or non-JSON final message, or one that fails the schema, is an `invalid-result` error carrying the session id, so `agent.run` asks the same session once to correct it. pi exits 0 in JSON mode even when the model request failed, so a final assistant message with `stopReason` `error` or `aborted`, an `auto_retry_end` with `success: false`, or an aborted `agent_settled` fails the run; a usage or rate limit (429, quota, billing, overloaded, or a provider retry delay beyond pi's limit) is a `usage-limit` error and any other failure a `process` error, so the next listed agent can take over. The session id comes from the session header, usage is summed over assistant `message_end` records (input counts cache reads and writes), and an agent's `effort` becomes `--thinking` (`ultra` as `max`).

Harness-native subagents are allowed within an agent run, but they remain part of the lead run and do not become independent Conveyor runs.

### Task

A task is a named unit, `group.camelCase`, in the registry (`src/tasks/<group>.ts`). The groups are `item`, `workspace`, `change`, `ci`, `agent`, `script` and `conversation`, plus the deprecated `legacy` group. The generated reference is `docs/tasks.md`. There are four kinds:

- **load**: the sole writer of one provider snapshot of the item context (`item`, `workspace`, `change`, `ci`). Safe to re-run. Loads are implicit and never appear in a stage list.
- **check**: deterministic validation over the context keys it declares in `reads`. It writes no context snapshots. Normally it has no I/O; a check declaring `refreshesProjection: true` may idempotently refresh derived display evidence after verification. Returns `pass`, `pending(message, { after })` or `fail(message, { details, route })`. Only checks appear in an `exit-gate`; an action list may also run a check when it needs that validation before a later action.
- **act**: reconciles external state toward a desired result (observe first, do only the missing work), declares the snapshots it `invalidates`, and is safe to resume after a crash. Acts appear in `actions`.
- **tool**: callable only through an agent's scoped MCP grant (see section 13). Never listed in a stage.

Every task declares `reads`, `writes` (loads and engine-captured outputs only) and `invalidates`. A task sees a deep-frozen copy of only the keys it reads. A provider snapshot has one writer, its load task; acts never patch it, they invalidate it and the engine reloads before the next reader. `agent` and `script` are engine-captured act outputs and `checkpoints` is engine-owned. Tasks never sleep or poll: "not yet" is the `pending` result and the engine waits. The configuration compiler validates task kinds, dataflow on every conditional path, unique instance ids and routes, and emits the expanded plan, including implicit loads, to `conveyor config check`.

### Stage

A stage is configuration tying together `id`, `concurrency`, `retries` (default 2), an optional `childrenStartAt`, an optional `approval: manual`, an `actions` list, and a non-empty `exit-gate` list. It has no semantics beyond its tasks; the engine assigns none to a stage name. Execution is specified in section 8. *Legacy:* a stage may instead be written with exactly one producer (`run`: an agent, a JSON process or a source action), enter and exit checks, concurrency, labels, retry policy and `afterSuccess` lifecycle actions; the compatibility compiler turns it into a task plan (section 8, Legacy lifecycle).

**Function gates.** An `enter-gate` list (before the actions) and an `exit-gate` list may hold function entries `{ id, gate: "<file>#<function>", with?, onFail? }` next to task entries. The file is JavaScript or TypeScript under `<home>/scripts/`; the service evaluates it itself, with no worker job, in a container on the coordinator (the root `settings.containerRuntime` and the effective `settings.image`; without either the gate is an error, never the host) with no network, no environment and only its scripts folder read-only, against a versioned, secret-free context (version 1), and it returns `{ pass, message? }`. The failures of a list are reported together and the first failing entry's `onFail` routes (exit-gate default `retry`, enter-gate default `stop`); an error always stops the item as `blocked`. Every evaluation is recorded in the item's history. Configurations without function gates keep their plan hash. See docs/configuration.md.

## 6. Configuration

Configuration lives in the Conveyor home (`<home>/config`, often a private Git repository), outside the installed executable and the managed repositories. It has exactly one entrypoint, `conveyor.yaml`, which holds everything or places content in other files with tags written where the content belongs:

```yaml
settings: { runners: 4 }
web: { listen: 127.0.0.1:7788, publicUrl: https://conveyor.example.com }
providers: !include providers.yaml              # the file's content
harnesses: !include builtin:harnesses.yaml      # a packaged default
agents: !include_dir_merge_named agents/        # the maps of every file, merged; duplicate keys are an error
pipelines: !include pipelines.yaml
repositories: !include_dir_named repositories/  # one file per repository, named by its id
```

`!secret <key>` takes a value from `secrets.yaml` beside the entrypoint, which is never committed; secret values are redacted from every display, export, log and stored snapshot. Paths in tags, and relative paths inside an included file, resolve from the file that declares them. Includes nest; a cycle, a duplicate key from a directory tag, or a missing secret is an error naming the file and key path. All files are composed and schema-validated at startup. An invalid configuration prevents the service from starting and reports the file and key path of each error. Restarting the service is required after a configuration change. With a home, unset state paths default to `<home>/state/conveyor.sqlite`, `<home>/logs`, `<home>/worktrees` and `<home>/artifacts`, and the dashboard listens on `127.0.0.1:7788`.

A configuration directory of YAML files merged by key (with `settings`, `web` and `labels` declared once) is deprecated. It still loads with its v0.1 defaults (state under `<directory>/data`, port 4300). `conveyor config migrate` converts it to an entrypoint and verifies the compiled plans and effective configuration. Verification accounts for the native script execution declarations when the operator opts in to adding them.

The validated configuration receives a content hash stored with every run and with every item context. A removed/renamed current stage or incompatible label mapping blocks that issue with a configuration-drift warning instead of guessing a migration. Each compiled stage plan also receives a hash, stored in the item context by the stage that writes it. When an item is parked mid-stage and the compiled plan of that stage has changed, the stage restarts from its beginning under a new epoch with one conversation note; it is never resumed against a plan that may not contain its cursor (section 8, Durable execution). A change elsewhere in the configuration leaves a parked stage, and any approval it holds, in place.

### Canonical names

The canonical configuration names the three provider roles and the harnesses: `providers.items` (issue trackers), `providers.code`, `providers.ci`, `harnesses`, agent `harness` and `access`, and repository `items` and `code`. The loader translates them to the older names (`sources`, `codeHosts`, `ci`, `runners`, `runner`, `workspaceAccess`, `source`, `codeHost`), which keep working. Using the old and the new name for the same thing is an error, and equivalent documents produce the same hash. `labels` may sit on the item providers (every one must carry an identical block) or at the top level.

### Task entries, guards and overrides

A task entry has `id`, `task`, `with`, `wait`, `onFail` and `when`. `id` defaults to the task name when that name occurs once in the list and is required otherwise; instance ids are unique within a stage. Overrides, execution records, script results and idempotency keys address the instance id, never an array index or task name. `with` is validated against the task's schema at load time. `wait` is `{ timeout, poll }` (`timeout: unlimited` never expires); each field comes from the repository override, else the entry, else the task's own default, else `settings.taskDefaults.wait` (default timeout 30m, poll 1m). An open request at `change.merged` waits with this effective setting and subscribes to its change delivery, so a merge can wake the gate before its next poll. `onFail` is `retry`, `{ return: <stage> }` or `{ stop: <state> }` (section 8). `when` is a guard from a closed vocabulary, `ci.enabled`, `ci.required` or `ci.advisory`, evaluated at load time from the repository's CI mode; a task whose guard is false is left out of the plan, and an exit gate must still be non-empty. There are no expressions, loops, variables or message templates.

A repository changes a task without copying the pipeline through `overrides.stages.<stage>.<actions|exit-gate>.<instance id>` (`with`, `wait`, `onFail`). Naming a stage, list or instance that does not exist is an error. A repository may declare `agentEgress` (section 19; optional, and without it agents keep the same filesystem sandbox and environment but an unrestricted network); these are security inputs, not task expressions. A repository's `ci` is `{ provider, mode: required | advisory | disabled, ignoreChecks }` (section 8, CI modes).

### Native stage entry approvals

A native stage may set `approval: manual`; no other approval value is valid, and legacy stages do
not accept the field. On entry, before any action, Conveyor persists a wait and releases its runner
permit. The Board displays the item in that stage and offers a configured entry approval only to a
signed-in superuser through the CSRF-protected command. The receipt records the account and time
and is scoped to the item, stage, stage epoch and attempt. It survives a service restart for the
same visit, while a retry, return or plan restart creates a fresh visit that needs a fresh receipt.
The approval event wakes only that waiting visit. Entry approval is independent of configured
manual exit gates and board approvals: they retain their existing post-check timing and controls.

### Follow-up acknowledgement stages

`item.followUps` lets a native pipeline opt into a final, no-agent acknowledgement stage without
changing the packaged built-in pipeline. Configure an empty `actions` list and a manual exit-gate
entry, normally after cleanup:

```yaml
- id: follow-up
  actions: []
  exit-gate:
    - { id: acknowledge-follow-ups, task: item.followUps, manual: true }
```

The task reads the issue body's managed Follow-ups section. With no notes it passes immediately.
With one or more notes it creates a task-specific automatic manual gate, keeps the item waiting,
and sends the existing questions-category notification once. A superuser's board acknowledgement
is durable for that stage visit; clearing notes wakes a waiting visit, while editing notes after
acknowledgement does not reopen it.

Settings added by task chains: `maxReturns` (default 5, the cross-stage `return` budget), `continueBlockedWork` (default off; with `web.steering` configured, `agent.run` turns a `blocked` result that names only findings, failing tests or unsatisfied criteria the item's evidence still shows into a `return` that consumes one `maxReturns`, instead of a stop), `stopFreeTarget` (default 90, 0 to 100: the Reports page's target for the share of merged items that reach their merge without a stop), `taskDefaults.wait`, and `history.contextSummaryBytes` (default 65536, the bound on the stored item context).

### Packaged defaults (and the deprecated import)

The reference configuration (providers, harnesses, agents with exact task grants, the `delivery` pipeline and the agent instructions) is versioned in this repository under `examples/config`, one section value per file, and embedded in every release executable. An entrypoint selects a file with `!include builtin:<file>`; packaged files are materialised under `<home>/state/builtin/<digest>/` so agents can read instructions by path, and their content is part of the configuration hash. A section either includes a packaged default or is the operator's own; there is no merging of defaults with overrides beyond repository task `overrides`. The former `midgame-actions` provider and `midgame-delivery` pipeline are not built in: copy any still-used definition to private configuration before upgrading. The removed `allowedHumanLogins` provider setting is rejected during configuration validation; dashboard authentication remains the authorization boundary.

A local file may still import a directory of a Git checkout at a pinned ref (`import: { repository, ref, path }`), read with `git ls-tree` and `git show` and materialised under `<settings.artifacts>/config-imports/<sha>/`. This is deprecated in favour of packaged defaults: it loads with a warning, and `conveyor config migrate` inlines it. `conveyor config compare` prints two configurations' compiled plans side by side with a summary of added, removed and changed tasks, routes and waits.

Illustrative native configuration (the shape of the reference configuration; not a built-in pipeline):

```yaml
settings:
  runners: 4
  database: /srv/conveyor/state/conveyor.sqlite
  logs: /srv/conveyor/state/logs
  workspaces: /srv/conveyor/state/worktrees
  artifacts: /srv/conveyor/state/artifacts
  reconcileInterval: 5m
  maxReturns: 5
  continueBlockedWork: false
  stopFreeTarget: 90
  history:
    contextSummaryBytes: 65536
  retries:
    infrastructureAttempts: 5
    usageLimitAttempts: unlimited
    minBackoff: 30s
    maxBackoff: 30m
  taskDefaults:
    wait: { timeout: 30m, poll: 1m }

web:
  listen: 127.0.0.1:4300

providers:
  items:
    github:
      type: github
      webhookPath: /hooks/github
      autoConfigureWebhook: false
      labels:
        enrollment: conveyor
        stageTemplate: "conveyor:{stage}"
        states:
          done: conveyor:done
          blocked: conveyor:blocked
          rejected: conveyor:rejected
          error: conveyor:error
          needs-input: conveyor:needs-input
          needs-intervention: conveyor:needs-intervention
        metadata:
          closable: conveyor:closable
          orderTemplate: "conveyor:order:{number}"
  code:
    github: { type: github }
  ci:
    actions: { type: github-actions }

harnesses:
  codex:
    type: codex
    command: codex
    sandbox: workspace-write
    automaticApprovals: true
  process:
    type: json-process

agents:
  refiner:
    name: Refiner
    title: Product Owner
    harness: codex
    effort: high
    instructions: ./instructions/refiner.md
    access: read-only
    tasks: [item.get, item.guidance, workspace.get, conversation.get, agent.reportProgress,
            agent.askQuestion, item.comment, item.setCriteria, item.setTitle, item.setSystemLabels, item.setType, item.setFields, item.setRefinement,
            item.setParent, item.setDependencies, item.createChild]
  implementer:
    name: Implementer
    title: Software Engineer
    harness: codex
    effort: high
    instructions: ./instructions/implementer.md
    access: workspace-write
    tasks: [item.get, item.guidance, workspace.get, change.get, ci.getLogs, conversation.get,
            agent.reportProgress, agent.askQuestion, workspace.fetch, workspace.push,
            change.listFindings, change.comment, change.resolveFinding]
  reviewer:
    name: Reviewer
    title: Senior Reviewer
    harness: codex
    effort: high
    instructions: ./instructions/reviewer.md
    access: read-only
    tasks: [item.get, workspace.get, change.get, ci.getLogs, conversation.get, agent.reportProgress,
            change.listFindings, change.comment, change.resolveFinding,
            change.checkCriterion, change.uncheckCriterion]

# Deprecated: pipelines: and a repository pipeline: warn at config check, doctor and startup,
# naming the files and pointing to `conveyor config migrate --stages`.
pipelines:
  default:
    stages:
      - id: refinement
        concurrency: 3
        retries: 2
        childrenStartAt: next
        actions:
          - { id: refine, task: agent.run, with: { agent: refiner } }
        exit-gate:
          - { id: criteria, task: item.criteriaDefined }
          - { id: labels, task: item.labelsValid }
          - { id: children, task: item.childrenValid }
          - id: dependencies
            task: item.dependenciesMet
            wait: { timeout: unlimited, poll: 5m }
      - id: implementation
        concurrency: 2
        retries: 3
        actions:
          - { id: workspace, task: workspace.ensure }
          - { id: implement, task: agent.run, with: { agent: implementer } }
          - { id: ensureChange, task: change.ensure, with: { closingReference: true, criteriaChecklist: true } }
          - { id: startCi, task: ci.start, when: ci.enabled }
        exit-gate:
          - { id: pushed, task: workspace.pushed }
          - { id: criteriaSynced, task: change.criteriaInSync }
          - { id: ciDefined, task: ci.defined, when: ci.required, onFail: { stop: blocked } }
          - { id: ciGate, task: ci.passed, when: ci.required, wait: { timeout: 3h, poll: 1m } }
      - id: quality
        actions: []
        exit-gate:
          - { id: quality, task: change.qualityPassed, onFail: { return: implementation } }
      - id: review
        concurrency: 1
        actions:
          - { id: ciSettled, task: ci.settled, wait: { timeout: 3h, poll: 1m }, onFail: { stop: blocked } }
          - { id: review, task: agent.run, with: { agent: reviewer } }
        exit-gate:
          - { id: findings, task: change.findingsResolved, onFail: { return: implementation } }
          - { id: criteriaApproved, task: change.criteriaChecked, onFail: { return: implementation } }
          - { id: ciHead, task: change.headUnchanged, when: ci.required, onFail: { return: implementation } }
          - { id: mergeable, task: change.mergeable, wait: { timeout: 30m, poll: 1m }, onFail: { return: implementation } }
      - id: merge
        concurrency: 1
        actions:
          - { id: mergeReviewedHead, task: change.merge, with: { method: squash }, onFail: { return: implementation } }
        exit-gate:
          - { id: merged, task: change.merged, onFail: { return: implementation } }
      - id: deploy
        concurrency: 1
        actions:
          - { id: deployScript, task: script.run, with: { script: ./stages/deploy.ts, recovery: reconcile } }
        exit-gate:
          - { id: deployed, task: script.succeeded, with: { run: deployScript }, onFail: { stop: needs-intervention } }

repositories:
  example:
    items: github
    code: github
    ci: { provider: actions, mode: required, ignoreChecks: [] }   # required | advisory | disabled
    address: example/project
    folder: /srv/repositories/project
    baseBranch: main
    pipeline: default
    concurrency: 2
    agentEgress:
      allowLoopbackMcp: true
      httpsHosts: [registry.npmjs.org]
    overrides:
      stages:
        deploy:
          actions:
            deployScript: { with: { script: /srv/conveyor/stages/deploy-example.ts, recovery: reconcile } }
```

Secrets are environment variables and never appear in YAML:

- `CONVEYOR_USERNAME`
- `CONVEYOR_PASSWORD_HASH`
- `CONVEYOR_SESSION_SECRET`
- `CONVEYOR_GITHUB_WEBHOOK_SECRET`
- Any harness/provider credentials not already supplied by the CLI environment

### Legacy configuration (deprecated)

The earlier shape remains loadable: `sources`, `codeHosts`, `runners`, a top-level `labels`, a `checks:` section (a deterministic script plus an AI verifier agent), and stages written with `run`, `enterCheck`, `exitCheck`, `feedbackCycles`, `failurePolicies`, `failureState` and `afterSuccess`. A stage is either native or legacy, never both, and a pipeline with legacy stages still requires `successStatuses` and `failureStatuses`. It compiles to `legacy.*` tasks and runs through the same durable executor. Legacy `process` scripts carry no recovery declaration, so they stay behind the legacy adapter until classified `replay-safe` or `reconcile`. The shape and the AI verifier are to be removed once every repository is migrated. Illustrative legacy configuration:

```yaml
settings:
  runners: 10
  database: ./data/conveyor.sqlite
  logs: ./data/logs
  workspaces: ./data/worktrees
  artifacts: ./data/artifacts
  reconcileInterval: 5m
  feedbackCycles: 2
  labelPrefix: conveyor
  interruptGrace: 10s
  retries:
    infrastructureAttempts: 5
    usageLimitAttempts: unlimited
    minBackoff: 30s
    maxBackoff: 30m

web:
  listen: 127.0.0.1:4300
  publicUrl: https://conveyor.example.com
  steering:
    agent: operator
    workspace: /srv/conveyor/operator
    # Optional: inspect stopped enrolled items on this cadence. The scheduled grant is
    # restricted to diagnostics, eligible retries, and evidenced question answers.
    periodic:
      interval: 15m

sources:
  github:
    type: github
    webhookPath: /hooks/github
    autoConfigureWebhook: true

runners:
  codex:
    type: codex
    command: codex
    sandbox: workspace-write
    automaticApprovals: true
  process:
    type: json-process

agents:
  refiner:
    name: Refiner
    title: Product Owner
    runner: codex
    model: configured-model-name
    effort: high
    instructions: ./instructions/refiner.md
  implementer:
    name: Implementer
    title: Senior Developer
    runner: codex
    model: configured-model-name
    effort: medium
    instructions: ./instructions/implementer.md
  reviewer:
    name: Reviewer
    title: Senior Reviewer
    runner: codex
    model: configured-model-name
    effort: high
    instructions: ./instructions/reviewer.md
    workspaceAccess: read-only
  checker:
    name: Verifier
    title: Quality Verifier
    runner: codex
    model: configured-model-name
    effort: high
    instructions: ./instructions/checker.md
    workspaceAccess: read-only
  operator:
    name: Operator
    title: Conveyor Operator
    runner: codex
    model: configured-model-name
    effort: medium
    instructions: ./instructions/operator.md
    workspaceAccess: confined

checks:
  generic-enter:
    verifier: checker
  generic-exit:
    verifier: checker
  refinement-enter:
    script: ./checks/refinement.enter.ts
    verifier: reviewer
  refinement-exit:
    script: ./checks/refinement.exit.ts
    verifier: reviewer
  implementation-exit:
    script: ./checks/implementation.exit.ts
    verifier: checker

labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states:
    done: conveyor:done
    rejected: conveyor:reject
    blocked: conveyor:blocked
    error: conveyor:error
    needs-input: conveyor:needs-input
    needs-intervention: conveyor:needs-intervention
    waiting: conveyor:waiting
  metadata:
    closable: conveyor:closable
    orderTemplate: "conveyor:order:{number}"

pipelines:
  default:
    successStatuses: [done, skipped]
    failureStatuses: [blocked, rejected, error, changes-requested, needs-intervention]
    stages:
      - id: refinement
        run:
          agent: refiner
        concurrency: 5
        childrenStartAt: next
        enterCheck: refinement-enter
        exitCheck: refinement-exit
        feedbackCycles: 2
      - id: implementation
        run:
          agent: implementer
        concurrency: 2
        enterCheck: generic-enter
        exitCheck: implementation-exit
        afterSuccess:
          - sourceAction: pullRequest.ensure
            with:
              closingReference: true
      - id: review
        run:
          agent: reviewer
        concurrency: 2
        enterCheck: generic-enter
        exitCheck: generic-exit
        failurePolicies:
          changes-requested:
            action: returnToPrevious
        feedbackCycles: 2
      - id: merge
        run:
          sourceAction: pullRequest.squashMerge
        concurrency: 2
        enterCheck: generic-enter
        exitCheck: generic-exit
      - id: deploy
        run:
          runner: process
          script: ./stages/deploy.ts
        concurrency: 2
        enterCheck: generic-enter
        exitCheck: generic-exit
        feedbackCycles: 0
        failureState: needs-intervention
      - id: verify
        run:
          runner: process
          script: ./stages/verify.ts
        concurrency: 2
        enterCheck: generic-enter
        exitCheck: generic-exit
        feedbackCycles: 0
        failureState: needs-intervention
      - id: cleanup
        run:
          runner: process
          script: ./stages/cleanup.ts
        concurrency: 10
        enterCheck: generic-enter
        exitCheck: generic-exit
        feedbackCycles: 0
        failureState: needs-intervention

repositories:
  example:
    source: github
    address: owner/repository
    folder: /srv/projects/example
    baseBranch: main
    pipeline: default
    concurrency: 1
    systemLabels: [backend, web, mobile, infrastructure]
    refinement:                    # optional: GitHub issue type and organization issue fields
      fields: [Effort, Priority]   # writable by refinement (item.setFields)
      require: { type: true, fields: [Effort], section: true }   # enforced by item.refinementComplete
```

## 7. Issue enrollment and label semantics

The configurable default prefix is `conveyor`.

Conveyor labels have four roles:

- Enrollment: the base `conveyor` label.
- Progress: exactly one configured stage label, normally `conveyor:<stage-id>`.
- State: at most one configured waiting, blocking, or terminal label.
- Metadata: non-exclusive flags such as closable and sibling order.

Eligibility is resolved in this order:

1. No base `conveyor` label (whether or not other `conveyor:*` labels remain): the issue does not exist for Conveyor, open or closed. An item Conveyor already holds is purged (see "Item lifecycle and purge"); an issue it never held is ignored.
2. Base `conveyor` present: the rules below apply.
   Base `conveyor` plus `conveyor:paused` (the name is `labels.metadata.paused`): paused. The item stays visible with its stage and state labels, its running agent is stopped, and nothing new starts for it (stage, retry, follow-up or CI wait) until the label is removed, when it continues the same stage from the interrupted step. Reconciliation records the pause with the reason that the label is present.
3. A closed source issue is stopped immediately and no further delivery work is scheduled. It appears in the Done lane while its source close reason distinguishes completed work from other closure.
4. Base label plus a waiting, blocking, or terminal state: visible but not eligible until the corresponding question, retry, or explicit restart transition resolves it. Done and rejected never restart automatically.
5. Base label plus an open issue and no stopping state: active. A newly enrolled issue with no stage label enters the first configured stage; otherwise its one valid stage label selects the stage.

The effective enrollment-label event must be performed by a trusted account: an account with GitHub `write`, `maintain`, or `admin` permission, or a case-insensitive repository `extraTrustedLogins` entry. When its provenance is unavailable or untrusted, the issue remains visible with a warning but is not eligible. At trusted enrollment, Conveyor accepts the visible title and body as its initial agent-facing snapshot. Later title and body changes replace that snapshot only when their field editor is trusted; an untrusted or unverifiable edit preserves the prior snapshot and produces a field-specific warning until a trusted edit adopts the current text.

For every public repository, `conveyor doctor` and the authenticated repository dashboard show this
effective permission threshold, the configured extra trusted logins, and the three ignored input
categories: native review findings, post-enrollment issue title and body edits, and enrollment
labels. If source visibility or trust checks are unavailable, they identify that uncertainty rather
than claiming the safeguards are active. A skipped native review remains inspectable from item
history by its author and URL only; Conveyor never repeats its body or promotes it to an agent
finding without a trusted source action.

The expected closure caused by merging the issue's current Conveyor-managed PR is the sole exception to step 3: explicitly configured post-merge stages remain eligible until a terminal result. The merge may be performed by Conveyor or by a person; Conveyor records a confirmed current merged change and continues at the configured stage after merge without merging again.

Closed-item recovery handles both webhook delivery and missed or older source changes. A closed issue delivery, or a closed-and-merged pull-request delivery, resolves the affected item immediately. The periodic safety pass considers only visible stopped, blocked, paused, or closed projections whose stage or state has not changed for one hour; source edits and comments do not reset that window. It reads the current issue once. If that issue remains open it makes no further source read or mutation. For a closed issue with a current change it reads that change once: a confirmed merge follows the post-merge path, while no current merged change removes Conveyor's enrollment and control labels through a durable retryable source mutation and then purges the item. Unrelated labels are preserved. Recovery does not write while the repository is paused and retries a pending cleanup after it resumes.

Pausing interrupts the current process, releases its concurrency permit, and preserves its worktree. Restoring the base label starts a fresh agent process at the same incomplete stage using the existing worktree and current source state. Previous chat transcript is not injected.

After the final stage's cleanup, the packaged cleanup stage also checks `item.issueClosed`: the item's issue must be closed. It reads only the recorded merge of the item's change and the projected issue state; it calls no model and Conveyor never closes the issue. While the issue is still open within the grace period after the recorded merge (`graceMinutes`, default 10, long enough for GitHub's own auto-close) the check is pending and the item needs nothing from the owner. After it, the item stops as `needs-intervention` with the reason `Change #N merged, but GitHub did not close issue #M. ... close the issue as completed, or reopen the work.` The status comment (as its Blocker), the dashboard card and the Needs you list show that reason. When the issue is later closed (by a person or a late auto-close), the closed-item recovery resumes the stage, the check passes and the item becomes done with no warning left.

### Item lifecycle and purge

GitHub is the source of truth and the database only a cache. An issue with no Conveyor labels does not exist for Conveyor, open or closed. When Conveyor learns that an item lost its base `conveyor` label, or that it was closed without a merged change (Conveyor removes its labels first), it purges the item with one operation, `purgeItem(issueId)`:

1. Synchronously, before any GitHub request for the item, it kills the item's run (the agent process), ends the enrollment and fences in-flight work. The item is hidden from the board and every list at once.
2. It removes the item's workspace, worktree and local branch. Each step is recorded, so a restart finishes a purge that was interrupted and repeats no external change (workspace removal, GitHub write). A pending purge is kept in the database until it finishes.
3. Once cleanup is done it deletes every row of the item: the issue, stage state, journal, todos, notes, questions, relationships, runs, recorded source writes and the mirrored copy of the issue.

The append-only event log keeps the item's events (identifiers only) and adds `item.purged`. Done items keep their labels and stay visible; they are not purged. There are no `missing` or `offboarded` projected states and no Label problems entry for a purged item. Adding the `conveyor` label to the issue again onboards it as a new item (generation 1, first configured stage, fresh worktree). Items paused the old way were relabelled `conveyor` + `conveyor:paused` before purge applies. On upgrade, rows left in the old `missing` and `offboarded` states are queued for the same purge: their workspaces are removed, then the rows are deleted.

Only one configured stage label and one exclusive state label may be active. The default stage convention is `conveyor:<stage-id>`, but every mapping is configurable. Multiple stage labels, incompatible state labels, an unknown stage label, or a closed issue with an active pre-merge label produces a visible inconsistency warning and prevents scheduling until reconciled.

A valid external change to a control label is authoritative. Changing the selected stage or applying a stopping state interrupts the active attempt and moves the projection to that source-selected state. Edits to requirements, acceptance criteria, dependencies, or ordinary system labels update the projection but do not interrupt the active attempt; later verification uses the latest values.

Conveyor records the successful checkpoint and a pending transition locally, replaces only the labels it owns while preserving unrelated labels, and confirms the source update before making the next stage schedulable. A source update failure retains the durable checkpoint but leaves the issue at the prior source stage with a visible pending-mutation/error state; recovery retries the idempotent mutation rather than rerunning the producer. The issue never runs ahead of its source labels.

Terminal/default labels include:

- `conveyor:done`
- `conveyor:closable`
- `conveyor:paused` (pauses the item while present)
- `conveyor:reject`
- `conveyor:blocked`
- `conveyor:error`
- `conveyor:needs-input`
- `conveyor:needs-intervention`
- `conveyor:waiting` for an automatic infrastructure/usage retry
- `conveyor:order:<number>` for siblings

These names are defaults, not core constants; the configuration maps logical presentation states to source labels.

## 8. Stage execution, gates and durable state

### Stage semantics

A stage has an optional entry approval followed by two task lists run for one item by the stage executor:

1. **Entry approval** is present only when the native stage sets `approval: manual`. The item waits before actions until a superuser records a visit-scoped receipt; the durable wait releases the runner permit and resumes after the receipt's approval event.
2. **`actions`** do the stage's job, in order. Before each task the engine runs the load task for every snapshot key the task reads that is not loaded or was invalidated by an earlier act. A passing act's output is captured only for engine-captured keys, and the snapshots it invalidates are marked stale.
3. **`exit-gate`** proves the job is done. On entering the gate (and re-entering after a park) nothing it reads is trusted; checks run in order and the first that does not pass decides. When every check passes the gate is open, gate-scoped checkpoints are recorded, the cursor is cleared, and the item advances: Conveyor records the pending source transition and the next stage becomes schedulable only after the source label change is confirmed.

There are no arbitrary entrance tasks; `approval: manual` is the sole configured entry gate. Conditions the next stage requires otherwise belong to the previous exit gate. A person may relabel an item straight into a stage and so skip that gate; acts therefore validate their own safety preconditions (for example `change.merge` checks the reviewed head and `workspace.ensure` checks the workspace).

A task returns `pass`, `pending` or `fail`. A thrown error is an infrastructure error, not a domain failure, and uses the bounded infrastructure and usage-limit retry policy without consuming a stage retry. Retries back off exponentially from `settings.retries.minBackoff`, doubling up to `maxBackoff`. After `infrastructureAttempts` consecutive failures of the same stage the item stops as `error`, with one conversation note giving the reason; usage-limit failures (runner usage limits, provider rate limits) are bounded by `usageLimitAttempts` instead, which defaults to unlimited. A successful execution resets the count.

### Waiting

`pending` means "not yet" (CI still running, a dependency not satisfied, an agent asked a question). The engine persists the cursor (list, task instance, state `pending`), the time it first became pending, the next wake-up and the deadline, releases all permits and sets one board status line; repeated polls do not post conversation messages. A pending result may name the events it waits for (`waitFor`: the head's CI finishing, a pull request changing, a blocker changing), recorded with it as durable wait subscriptions. Where Conveyor manages the repository's webhook such a task sleeps until one of those events wakes it, at most until `settings.events.fallback` for its kind of wait (an earlier `after` still wins); a run woken by its event reuses the pull request's last read state unless a delivery about it arrived, and a run at the deadline reads fresh. In a polling repository, and for waits without events, the item is woken after the task's `wait.poll` (or the `after` the check supplied). An answered question, an approval or another operator action also wakes it. A lost delivery therefore delays a wait by at most its fallback and never changes its result. Independently of webhooks, while a CI or change wait of a repository is pending the service runs one `gh event listen` process for that repository; a completed check suite, a review, a merge conflict or a branch change it reports makes the matching pending wait due at once (the task still reads the source, so the event decides nothing). If `gh` is missing, too old or not logged in, or the listener exits, Conveyor logs one warning per failure, the waits keep polling at their interval, and the listener restarts with a backoff while a wait is pending; it stops when no wait of the repository is pending and when the service stops. `wait.timeout` runs from the first pending time and survives restarts; at expiry the task fails with "did not finish within <timeout>" and is routed by its `onFail`. Dependency waiting has no timeout unless configured.

- A pending **action** keeps the cursor on that task. Completed earlier actions are replayed from the journal, not repeated. An act past its deadline is not invoked again.
- A pending **gate check** parks the item; later the whole gate is re-evaluated with fresh loads and the actions are not repeated.

### Routing: onFail, retries, maxReturns

A failing task is routed, in order, by the route the task result carries, the instance's `onFail`, or the list default. A task result may carry only `retry` or `stop`: no task names a stage, so where a failure returns to is decided by the pipeline's `onFail` alone. Conveyor's code knows no stage by name; stages, their order, their icons and their routes come only from the configuration.

- `retry` (default for an exit-gate failure): run the stage's actions again as the next attempt with the failure message and details as `run.feedback`, while the attempt number is at most `retries` (so a stage makes up to `retries + 1` attempts). When retries are exhausted the stage stops as `blocked` with the last failure. Usage-limit and infrastructure retries do not count.
- `{ return: <stage> }`: leave this stage and return to another stage of the pipeline (normally an earlier one; the compiler rejects an unknown stage and the stage's own id) with the failure as required fixes and evidence. The number of returns is counted per item in the context; reaching `settings.maxReturns` stops the item as `blocked` with a loop-guard reason that gives the used returns of the current plan by the stage that sent each. The counter resets when the item leaves the pipeline, when a replacement test plan is recorded (`item.setTestPlan`), or is stopped, so a person's unblock starts with a fresh budget.
- `{ stop: <state> }` (default for an action failure is `stop: blocked`): stop the item in a `labels.states` state with the failure reason as the required action.

Stage execution posts conversation messages only for failures, routing and stops. The one-time CI start announcement and the single final advisory-CI result are the explicit engine-owned exceptions. A conversation message holds at most 4,000 characters. An owner's message over the limit is rejected where it is typed; a longer message from Conveyor or an agent (for example a CI failure with log excerpts) keeps its beginning and is trimmed with a note of how much was cut, so reporting a failure never fails the stage.

### Producers: agents and scripts

`agent.run` runs a configured agent through its harness in the item's workspace and captures `{ agentId, status, summary, reason, sessionId, runId }`. Its outcome never opens a gate by itself:

- `done` passes the action; the exit gate decides whether the work is complete.
- `needs-input` parks the action until the question is answered, then continues the agent's session when the harness advertises `sessionResume` and otherwise starts a fresh attempt that carries the original question and answer. Both paths end in the same captured result; correctness never depends on session resume. A session whose stored record is missing, damaged or larger than 32 MiB is not resumed: the run starts a new one with the question and answer, and records why.
- `blocked` and `rejected` stop with the agent's reason.
- `changes-requested` passes only when the run recorded at least one review finding with `change.comment`; without a finding the result is invalid and stops as an error.
- An invalid structured result is returned once to the same agent, in the same session, with the validation message. A second invalid result ends the attempt as an infrastructure error, retried with the executor's backoff. Any other unexpected result stops as an error with an actionable reason.
- With `agents`, the next agent runs only when the previous one's harness cannot run: a usage limit, an expired or refused login, a process that fails or cannot start, or a missing CLI. Workspace, MCP, protocol and invalid-result errors never fall back.

`script.run` runs a repository script with the script protocol on stdin and must declare `recovery: replay-safe | reconcile`; the compiler rejects a `script.run` without it. `replay-safe` is for side-effect-free checks, observations and no-op deploys and is applied again after a restart. `reconcile` passes a stable idempotency key to the script and gives it an `observe` phase: after a restart the engine observes first, records `already-applied` as complete, applies only after `not-applied`, and stops as `needs-intervention` on `indeterminate` instead of repeating an external effect. `script.run` itself passes whenever the script completes; its bounded result is stored per instance and `script.succeeded` fails the gate, with the summary, when the script reported failure. The protocol is in `docs/tasks.md`. A `script.run` step may opt in with `reuse: unchanged-inputs` (the only value; absent means the step behaves as described here): a script eligible for reuse depends only on the code inputs and its effective configuration, so while the item's HEAD commit, index, tracked and non-ignored working files, merge base with the base branch, script file content, effective settings, environment and (on a worker) selected image are unchanged, `script.run` does not start the script again and passes with the result of the same item's and step's last successful execution, which survives a restart. A failed, interrupted or lost execution is never reused, nor is a result of another item or step; inputs that cannot be established (not a Git worktree, an unresolved base branch, an unreadable script) run the step, and on a worker the step is reused only when the worker it would be placed on selects the image the success ran from (as a run would prepare it, `pull: always` included); a worker that cannot say runs the step. A `reconcile` step that resumes observes first and never takes a stored result. A reuse is recorded as the `step.reused` event and as an execution in the item's Activity that names the original one. A script's environment is exactly the `settings.environment` of the root, the repository, the native stage and the step (`with: { settings: { environment } }`) plus the run's `CONVEYOR_RUN_ID`, `CONVEYOR_REPOSITORY_ID`, `CONVEYOR_ITEM_ID` and `CONVEYOR_STAGE_ID`; nothing else is inherited from the service. A native `script.run` step without `sandbox: false` goes to a connected worker and runs there in a container of its effective `settings.image`, for `apply` and `observe` alike; a step without an effective image is a configuration error (`config check` and the run itself name the step and the levels where an image can be set), and the coordinator never starts it, in a container or otherwise. The confinement of the step, which a worker applies to its container, is: an empty filesystem holding the writable working folder (the workspace, else the repository folder), the exact script file, the exact `with.readableFiles` entries (relative entries resolve like `with.script`; a missing entry or a directory fails setup), the interpreter, the union of `settings.writableRoots` and `settings.toolchainPaths` of the root, the repository, the effective native stage and the step (`with.settings`), in that order and deduplicated, and a private `HOME` and `TMPDIR` that replace the service's. When the working folder is a linked Git worktree, the step also gets that worktree's Git paths read-only at their host paths (its own git dir and, from the common dir, `objects`, `refs`, `logs`, `packed-refs`, `config` and `info/exclude`; never `hooks` or another worktree), and a `.git` file or `commondir` that points anywhere but that worktree's own Git metadata fails the step's setup. With repository `agentEgress` the script gets its own network namespace limited to the union of `settings.httpsHosts` of the same four levels, with the run network's proxy variables replacing the service's proxy variables; without `agentEgress` it keeps the host network. The request, result, exit 75, `transient: true` and idempotency-key contract is unchanged. A failure to set the sandbox up (the interpreter missing, a declared file missing or not a regular file, a grant that exposes Conveyor's state) is an `InfrastructureError`: the executor retries it under `settings.retries` as it does an agent run, the script never runs on the host as a fallback, and no result is recorded. Interrupting or pausing the item, or the process runner's timeout, ends the script's whole process tree. `settings.image` (`{ reference, pull: missing | always (default missing), platform?: linux/amd64 | linux/arm64 }`, strict) may be set in the root `settings`, the repository's, the native stage's and the step's `with.settings`; the most specific level that sets it wins as a whole object (root, repository, stage, step; never merged field by field, unlike the access lists), `resolveStepImage` returns it, and a step with `sandbox: false` or with no image at any level has no effective image. A sandboxed step with an effective image runs in a container started by `settings.containerRuntime` (`docker` or rootless `podman`) from that image, prepared for the host platform first: the working folder is mounted read-write at `/workspace` (the working directory), the script read-only, the process runs as the service user with an init process as PID 1 (`--init`; Podman needs an init binary such as `catatonit` on the machine, which `conveyor worker doctor` checks) and no host network, a private `HOME` and `TMPDIR`, only the configured environment, and the `writableRoots`, `toolchainPaths` and `readableFiles` grants as bind mounts at their own paths; a repository may set `settings.packageCache` (`{ target }`, strict, an absolute container path, repository level only), and then its containerized steps also mount that repository's own named volume (named from the repository id, never shared with another repository) read-write at `target`, created on first use (on Docker a short root `chown` helper prepares a fresh volume for the service user), while without it nothing is mounted and host steps ignore it; with repository `agentEgress` the container joins a private run network (a holder container with no network of its own, sharing its namespace) whose only route is the data-plane proxy, with the same proxy variables as every run network, and a run network that cannot be set up is an `InfrastructureError`; a failure to prepare the image or start the container is an `InfrastructureError` and the script never runs on the host. A sandboxed step without an effective image is a configuration error, and `sandbox: false` steps run on the host. The only per-step opt-out is `with: { sandbox: false }`, which runs the script directly on the host with the service's `HOME` and `TMPDIR`; `sandbox` accepts only a boolean and a string fails validation. `conveyor config check` (text and `--json` `scriptSteps`) reports each effective native script step that sets `sandbox: false` by repository, stage and step as explicit host execution, from the compiled plan, so skipped stages are omitted and repository overrides apply; sandboxed steps are not listed there. `conveyor config check` also runs the static sandbox setup check for each effective sandboxed native step, with the repository folder standing in for the working folder and the working-folder checks skipped (the packaged placeholder deploy and verify scripts are not checked). It reports each step that cannot be set up by repository, stage and step with the reason, secrets redacted and, in text, line breaks escaped; `--json` lists them as `sandboxSetupErrors` (`repository`, `stage`, `step`, `reason`) with `valid: false`, and any such error exits 3 in both modes while the host-step report is still printed. Legacy script stages and check scripts keep running on the host and are outside this setting. To keep existing native steps on the host when upgrading, `conveyor config migrate --preserve-script-host --to <dir>` writes `sandbox: false` on them.

### No AI verifier

Native stages contain no AI verifier. The AI verifier agent and the `checks:` section are legacy-only, behind `legacy.enterCheck` and `legacy.exitCheck`. Deterministic checks own every gate over structured evidence; judgement lives in the refiner, implementer and reviewer agents, and the reviewer's judgement reaches the gate only as criterion approvals and findings (Review evidence, below).

### Durable execution

- **Context.** One latest context per item is persisted after every completed task with an incremented version, and an append-only history row (version, stage, epoch, task instance, context) is kept per save. It carries `schemaVersion`, `configHash` and the provider snapshots; large logs stay artifacts and only bounded summaries enter the context. Failed CI runs' logs share a fixed budget when loaded and keep their failing-test blocks ahead of the tail. A context over `settings.history.contextSummaryBytes` first has those CI logs shrunk until it fits; only a context still over the limit is an error naming its largest key and `settings.history.contextSummaryBytes`, and it stops the item as `error` on the first failed save instead of being retried. The `change` key keeps open findings and open review threads in full (a thread is open when unresolved or resolved with a new unanswered counted comment) and carries closed history only as counts (`closedFindings`, `settledThreads`); SQLite keeps every finding and every review thread, and `change.listFindings` returns all stored findings under the existing trust rules. When a compacted context is still too large, the item stops with guidance to raise `settings.history.contextSummaryBytes`.
- **Journal and idempotency key.** Before an act mutates anything the engine persists a `planned` execution record keyed by the SHA-256 of item, stage, stage epoch, attempt and task instance, then marks it `running`, and finally `completed` or `failed` with the result. A key alone is not enough: on resume the act is told it was resumed, observes external state, performs only the missing work, and the engine replays an already completed execution's stored result instead of running it again. This closes the window between an external side effect and the local commit.
- **Reconcile.** Provider acts (`change.ensure`, `change.merge`, `workspace.ensure`, `workspace.cleanup`, `ci.start`) observe first (an existing change request, an already merged change, an existing worktree, a marker for a rerun already issued). Mutating MCP tool calls use the same journal keyed by run, tool name and the hash of the input, so a retried call returns the stored response and cannot duplicate a comment, relationship or push.
- **Epochs and fencing.** Each item has a stage epoch. Every stage, state or enrollment change bumps it and drops the cursor in one transaction. Every context and journal write is fenced by the epoch the executor started with; a late task from before a pause, relabel or return fails the fence and the run ends as superseded without mutating or advancing the item.
- **Cursor.** The stage cursor records stage, epoch, attempt, return count, current list and task instance, state (`planned`, `running`, `pending`, `completed`), feedback, and the pending time, wake-up and deadline. A restart resumes from it.
- **Board approvals.** The label `<labels.enrollment>:<stage>:approval-required` (or the stage's `labels.approvalAliases` entry) on an enrolled item requires one board approval for that native stage; the label is the only record of the requirement. The panel switch, `conveyor item require-approval <item> --stage <id> [--off]` and the operator MCP tool `item_require_approval` add or remove it, each recording the change once in the item history, and a person may add or remove it on the source. Approving stays a dashboard-only action. A label of that form that matches no configured stage only warns on `conveyor item show` and the dashboard and does not make the item inconsistent. On upgrade, panel requirements of items still in play become labels once. A superuser may require one board approval for an enrolled item's current or future native stage. It is a final synthetic exit gate after every configured task has passed, including a configured `manual: true` task, and it can be the only gate on a native stage. Configured manual gates remain separate, task-specific requirements: their receipts do not authorize the board gate and a board receipt does not authorize them. A board receipt records the item, stage, stage epoch, attempt, account and time, and is fresh for every retry, return and plan restart. Adding a board approval while the current exit gate is evaluated fences its epoch; removing an unapproved waiting requirement wakes that visit.
- **Approval needed on the board.** An item that is not stopped (`blocked`, `error`, `needs-input`, `needs-intervention`, `rejected`) and whose current gate waits for a person (protected paths, a configured manual gate, an entry approval, or a board approval required by the approval label; not a Follow-ups acknowledgement) carries an `approval` view: its kind, the stage's configured name (else its display name), a plain reason, the matched paths of a protected-paths gate, the head it waits on and the change request's URL. **Needs you** lists such an item once, after stopped items and questions, as a card tagged "Approval needed" with the reason and no stop edge; the card has no form and opens the item. The item page shows a banner before the item facts with the reason, the matched paths and the change link; a superuser gets a primary Approve button posting the `gate.approve` form (with `headSha` only for protected paths), other users see that a superuser must approve. The board card shows an "Approval needed" badge and keeps its Needs you filter. A stopped item with a waiting gate is shown as stopped only. The server still refuses non-superusers.
- **Protected-path approvals.** The opt-in native exit-gate check `change.protectedPathsApproved` takes `with.paths`, a non-empty list of glob patterns relative to the repository root (not blank, not starting with `/`, no `..` segment; no other key), which a repository may replace through `overrides.stages.<stage>.exit-gate.<id>.with.paths`. It reads the code host's complete changed-path inventory for the current change head, including deleted paths and both sides of a rename; an inventory the host cannot verify as complete is an infrastructure error and is retried, never a pass or a failure. A head matching no pattern passes without a receipt. A matching head waits, without `manual: true`, for a superuser's approval through the board's CSRF-protected `gate.approve` command, and the pending message names every matching path. The command takes an optional `headSha` (the head the form was shown for); the receipt is stored with that head (`manual_gate_head_approvals`), is valid only for the stage epoch and attempt of its visit, survives a restart, and never satisfies another head. A submission for a head other than the one the gate waits on is refused with the message that the change has new commits since the page was shown and must be reviewed again; nothing is recorded. The pending result also records the matching paths (`approval.paths`) so the board can list them. The check belongs in the review exit gate, so the `reviewPassed` checkpoint, which `change.merge` requires to equal the live head, is recorded only for a head whose protected paths were approved or untouched. Configured manual, entry and board approvals are unchanged. Packaged stages do not use it.
- **Code unchanged during a stage.** The opt-in native check `change.codeUnchanged` fails when the item's committed code changed while it was in the stage. When the item enters a stage with such a check, the engine records, in SQLite and once per entry, the head of the item's workspace and the head published on its branch; a retry, restart or failed or interrupted run never moves them, and each new entry replaces them. At the gate each is compared with its head now by replaying the earlier head's own changes onto the later head's merge base with the base branch and comparing trees, so a deletion, a binary or mode change, an unpublished commit and a commit pushed by anyone count, while uncommitted edits and base-only commits of a rebase do not. A failure names the stage-entry commit and the evaluated commit; a comparison that cannot be made fails. The check's `onFail.return` must name an earlier stage than its own (checked on the effective route, repository overrides included), and a return counts against `settings.maxReturns`.
- **Deploy check.** The opt-in native exit-gate check `deploy.deployed` (group `deploy`, kind check, flags `observesExternal` and `requestsRerun`) passes once the merged change is deployed, with no script and no `sandbox: false`. `with` names exactly one target, `workflow` (a workflow file name such as `cd.yml`) or `status` (a commit status name such as `deploy/production`), and `reruns` (a non-negative integer, default 0, only with `workflow`); any other shape or key fails `conveyor config check` naming the entry, also when it comes from `overrides.stages.<stage>.exit-gate.<id>.with`. It reads only through the code host's provider-neutral deploy reads (`src/codehost/deploy.ts`: a workflow's runs and jobs on a commit, a named commit status, whether one commit contains another, the newest commits of the base branch after one, and a rerun of a run's failed jobs; the GitHub implementation is in `src/plugins/github/`) and holds no agent run, script step, runner slot or worker job while it waits. It looks at the change's merge commit and at later commits of the base branch (the newest 20) that the host reports contain it; a result on any other commit never counts. No finished result is pending under the entry's `wait` (default timeout 3 h, poll 1 min), and a timeout stops the item as `needs-intervention` with a message naming the target and the merge commit. A workflow passes when its latest run on the commit succeeded as a whole (a job skipped on purpose is no failure); a status passes on `success`. A later deploy passes when it succeeded and, for a workflow, every job that failed for this change ran and succeeded there; it also makes an earlier failure good on a later evaluation. A failure stays pending while a later deploy that contains the change, or a rerun, is queued or running. Without an `onFail` a failure and a timeout stop as `needs-intervention` and never run the stage again (the task's `defaultOnFail`; an explicit `onFail` decides instead), naming the workflow and its failed jobs, or the status, with the commit and a link. With `reruns: N` the failed jobs of the failed run are rerun at most N times in total, each request recorded in `ci_marks` (kind `deploy-rerun`, per attempt) before it is sent so a restart never repeats it; the check never starts a deploy and never reads the running application. A pass records the deployed commit and a link in the stage's advance reason, which `conveyor item history` and the dashboard's journey show through the shared item-history view. Packaged stages do not use it.
- **Entry approvals.** A configured `approval: manual` is a durable synthetic action-list wait before the first action. Its receipt records the item, stage, stage epoch, attempt, account and time, and authorizes no other item, stage or visit. A duplicate approval is harmless; a stale receipt cannot authorize a retry, return or plan restart. It does not change configured manual exit gates or board approvals, which remain separate post-action controls.
- **Checkpoints.** `ci.passed` records `checkpoints.ciPassed` with the head SHA when required CI passes. When the complete review gate passes (`change.findingsResolved`, `change.criteriaChecked`, `change.headUnchanged`, `change.mergeable`) the engine records `checkpoints.reviewPassed` atomically with the head SHA. `change.merge` squashes only when the live head equals `reviewPassed.sha` and, when CI is required, `ciPassed.sha`. A passing `change.qualityPassed` gate records `checkpoints.qualityPassed` with the head SHA; when the repository configures `ci.quality`, CI is not disabled and a quality pass was recorded, `change.merge` also refuses a different live head and returns to implementation through its normal return route, so a replacement head (advisory CI included) must pass quality again. A changed head, conflict, or outdated base returns to implementation through the bounded return route, so required CI and non-manual approvals must be recorded again for the new head before fresh review and merge. An already merged change passes idempotently; closed, policy, and permission refusals stop, while transient code-host errors use infrastructure retries.
- **Restart on plan change.** When the item has a cursor in the stage and the stored context's `stagePlanHash`, written by that stage, differs from the hash of the stage's current compiled plan, the stage restarts from the beginning under a new epoch with one note ("The pipeline plan changed since <stage> started; the stage restarted from the beginning."). The stage plan covers its entry approval, actions and exit gate with each task's settings, route, wait and manual flag; concurrency is excluded. Changes to other repositories, other pipelines, other stages or unrelated settings do not restart it, so a manual approval bound to its epoch stays valid. A context without a `stagePlanHash` for the stage (written by an earlier version, or last written by another stage) falls back to comparing `configHash` with the running configuration. Completed acts are reconciled, not repeated, so the restart does not duplicate pushes, pull requests or merges. Migrate and roll back while the board is idle.

### CI modes

A repository's CI `mode` is `required`, `advisory` or `disabled` (default `required`):

- **required.** The implementation stage runs `ci.start` (starts label-triggered runs, reruns a cancelled run once per head, announces CI once per head) and its gate requires `ci.defined` then `ci.passed`. `ci.defined` fails as `blocked` when no applicable CI definition exists or the provider cannot prove whether one does: no CI is never success, so a deleted workflow cannot weaken the gate. `ci.passed` handles registration settling (default 30 s), queued and running checks, and failures. A cancelled run is rerun once per head by `ci.passed` itself (a check declaring `requestsRerun`), which keeps waiting and uses no feedback cycle and does not restart the agent; when that rerun was already used or the provider cannot rerun, the item stops `blocked` with a reason saying so and naming what to do (rerun the check or push a new head). A first diagnosed red run records its failed checks, bounded focused-log excerpts, and a deterministic fingerprint, then follows the gate's configured `onFail` route (the default for an exit gate without one), normally a return to implementation with the failure report as feedback; `ci.passed` sets no route of its own. When the same head returns to the gate with those failures still current (the same failed runs; an implementer that changed nothing, or a stage retry), `ci.passed` itself reruns each failed, non-ignored check once, keeps waiting, and uses no feedback cycle; it never reruns a passed, skipped or ignored check, and it requests nothing on the first visit that sees a head's failures. The first failure and each rerun request are durable per-head marks (`ci_marks`), written before the provider call, so a restart neither forgets the failure nor repeats the rerun. The original failed result still reported after the rerun is pending, not a failure. The rerun's own result is the newest run of the requested check that is not the original run and, where the provider reports the invocation a run belongs to (GitHub's workflow run), belongs to the original run's invocation; a same-name run of another invocation does not answer it, and the provider is asked for the requested invocation's result so a newer same-name run of another invocation cannot hide it. When that result failed, the item stops `needs-intervention`, scheduling no implementation attempt, with a report naming each check that failed again and linking its original and rerun runs where the provider gives links. When a failed check cannot be rerun, or the provider permanently rejects the rerun (`CiRerunRejectedError`), the item stops `blocked` with a reason naming the check and why; a transient provider error is an infrastructure error. The request is sent once and never retried by the transport, because an accepted rerun leaves the original run unchanged and a lost response cannot be told from a refusal; the gate keeps the reservation and waits rather than sending it twice. Only a write known not to have happened releases it: a repository pause, or a definite rate-limit refusal (HTTP 429, or 403 naming the limit; `CiRerunDeferredError`), which is retried on a later attempt, for a cancelled rerun too. A 5xx or lost response is ambiguous whatever its text says. Permanent rejections include HTTP 401 (invalid or expired credentials), 403, 404 and 422. A stored rejection is reconciled with the live checks: if an operator reran the refused check by hand and it passed, the gate passes without a flaky record. Each rerun is bound to the exact original run it was requested for and is followed until that check reports a terminal result: a check missing from the provider's list keeps the gate pending, a result that never started is an infrastructure error and a cancelled one stops `blocked` like any cancelled run (unless another requested rerun failed, which takes the `needs-intervention` stop and its links), a check added to `ci.ignoreChecks` meanwhile stops being awaited, and a stored rejection for it stops counting, and a different check that newly fails stops the item `blocked` because the head's one rerun is spent. A same-head visit counts as a return only when its task key differs from the visit that recorded the failures, so a resumed first visit never reruns early. When CI then passes, the item's history records a `ci.flakyFailure` event once for the head, naming the requested checks whose rerun passed. Advisory CI never reruns and never routes. A failure counts as repeated only when an earlier correction of this item named that check (or, for a check whose failing tests are named by the `ci.junit` report or its log, that test) and a new head was pushed after that correction: a failure observed again on the same head, for any reason (a stage retry, a restart, a re-evaluation), never counts as a repeat, and a check or test that no earlier correction named is sent back as an ordinary correction and counts against `settings.maxReturns`. The gate records, for each failed observation, what its correction named: one entry per failing test, else one per check with its diagnostics. When a failure on a new head names something an earlier correction of the same retry window named, the item stops for `needs-intervention` before another implementation attempt; the stop reason says another automatic retry will not fix it, names every failed check of the current head with its link, and says which of them (or which of their failing tests) repeated. Fingerprints ignore timestamps, durations, volatile IDs, temporary paths, SHAs, and check order while preserving check, test, and error changes. A passing required-CI observation, missing usable diagnostics, or a person or Operator retry prevents comparison with the prior failure. All reported checks of the current head count except `ignoreChecks`. The review gate re-checks the head is unchanged since CI passed. Defaults: timeout 3 h, poll 1 min (a reference configuration can set 8 h and 5 min). A failed or cancelled check whose own workflow run has not completed (another job of that run is still queued or running; the provider says so with `invocationOpen`) counts as still running: the gate waits, sends no rerun and records no failure, so the first failure and the rerun are decided once that run has finished, check by check (the wait is for every check of the head, below). The gate waits for every check of the head before it returns an item for failed CI: while any non-ignored check of the head is queued, running or yet to register, including one in another workflow run than the failed check, it stays pending and neither routes the item nor records the failure. The correction it then sends back names every failed check of the head, each with its link and, where its log or `ci.junit` report names them, its failing tests; a check that only sums up others (a `CI gate` job whose log lists only the results of the jobs it needs) is never the only check named while one of those others failed. A rerun that GitHub refuses with HTTP 403 because the run is still in progress is deferred, not a permission problem: the gate stays pending and sends the request again later, while any other 403 still stops blocked naming the missing Actions write permission.
- **Flaky tests (required CI).** A failing check's tests are named from its JUnit report (the repository's `ci.junit` locator; a report of another attempt of the same workflow is not evidence), else from an unambiguous test line of the runner's log, else the check is recorded by name with the test explicitly unknown. A test is *flaky* when it fails in one execution and not in another comparable one (the same check at the same commit; for a script step, the same code inputs), or fails at the change's base-branch commit with the same normalized error as on the head; a test failing in both of two executions is no evidence on that alone. Detections are stored per repository (`flaky_executions`, `flaky_tests`, `flaky_evidence`, `flaky_tracking`) with each execution's failure counted once, and the history gets `ci.flakyTest`. A first named failure with no evidence gets one same-head diagnostic rerun before it is routed; a failure that persists is compared with the base branch (`CiProvider.baseCommit`, then `list` and `reports` at that commit; unavailable comparison changes nothing) and, when nothing classifies it as flaky, goes the gate's normal route naming the failing tests. A failure of only known flaky tests keeps the item at the gate while the failed check is rerun; when `repositories.<id>.ci.flaky.maxReruns` (a non-negative whole number, default 1; diagnostic reruns count; 0 requests none) is spent, the item stops `needs-intervention` naming each failing test with its tracking issue or as untracked. A permanent refusal of a rerun stops `blocked`. A failure with no named test, a possible regression beside flaky ones, and an unconfirmed shared failure never take the flaky route, and advisory CI never reruns. A replay-safe `script.run` step that fails in a named test is applied again within the same budget; a `reconcile` step never is. With `ci.flaky.fileIssues` (default true) each named flaky test gets one standalone, enrolled repair issue in its repository (evidence: commits, runs, error, failing-execution count; criteria: remove the cause, keep the test enabled and its assertion, no retry, 20 consecutive passes under parallel load, the pull request states the count); new failures add a comment, a test that returns after its issue was completed gets a new issue linking the old one, and Conveyor never closes an issue.
- **advisory.** Only `ci.start` runs and the stage advances at once. Starting CI creates, or reuses, one durable watch per (repository, item, head SHA) that persists its settle and timeout deadline, holds no runner or stage permit, survives restarts and is polled by the service every minute. It posts the normal start announcement at most once and exactly one final message: pass, failure with run links and focused logs, or timeout (3 hours). A newer head marks the older watch `superseded` and its final message is never posted; starting the same head again reuses the watch. A finished CI run for the head makes its watch due at once; where Conveyor manages the webhook, the timer only reads CI at the CI fallback instead of every minute. The result is evidence only and never routes, stops or reopens the item.
- **disabled.** Tasks guarded by `ci.enabled`, `ci.required` or `ci.advisory` are omitted. The default review settlement action remains: it observes checks when the repository still runs them, but never makes their result a pass requirement.

Every default review first runs `ci.settled`. It persists a bounded wait for the current head's applicable checks to register and then leave queued or running state; the board names that head and unfinished checks with the next poll and deadline, and a restart resumes the same wait. A newer head is observed independently, so an older head cannot release review. Once checks settle, the task passes for both green and red CI and the reviewer makes the normal decision. If no applicable checks appear by the normal registration settle window, review proceeds under the repository's existing CI mode; if the action timeout expires, the item is blocked with its head and unfinished checks named.

### Review evidence

Review evidence is bound to the change head; the pull request is its projection.

- **Criterion approvals.** `change.checkCriterion` records `{ criterionId, reviewer, headSha, checkedAt }` per criterion (and the criterion's text hash) in Conveyor and then ticks the checklist in the pull request; `change.uncheckCriterion` withdraws it. Both tools take `criterionIds` (a list) for one `headSha`, or the legacy single `criterionId`; a call is all or nothing (an unknown id, a stale head, criteria that cannot be rendered or malformed checklist markers refuse every id and record nothing), records one event per criterion whose approval changed, and publishes the checklist at most once. Reviewers approve every non-manual criterion they verified for the current head in one `change.checkCriterion` call, and withdraw approvals a later finding invalidates with `change.uncheckCriterion`; findings remain one complete review round. A new head, or edited criterion text, invalidates earlier approvals. `change.criteriaChecked` requires every non-manual criterion (text starting `[Manual]` is manual) to be approved for the current head. The Markdown checklist is not authoritative; `change.criteriaInSync` only verifies it lists the item's criteria ids.
- **Base-test run.** `change.baseTestsRun` (an act; the repository's `settings.baseTests` is `{ command, report, interpreter?, testFiles? }`, strict, repository level only) runs the item's linked tests of non-manual criteria once, in the scratch base copy of the worktree (production code at the merge base; the linked test files and the files the change added or modified that match `testFiles` at the pushed change head, committed content only), in a container on the coordinator (the root `settings.containerRuntime` and the effective `settings.image`), never on the host; a run without either fails as an `InfrastructureError`. The command gets `{ tests: [{ file, name }], report }` on stdin, each (file, name) once in criterion order, and writes a JUnit report at the relative `report` path; its exit status is not an error. The captured `baseTests` result holds the head SHA, the merge-base SHA, the tests given with their criterion and every JUnit case (name, classname or null, outcome), or `not-configured` without the setting. A missing report, a symlinked or out-of-copy report, a report that is not JUnit or has no cases fails the step; an item with no linked tests runs nothing. The copy is released afterwards, and the step is an Activity entry of kind `script`. The act decides nothing about the stage.
- **Criterion test evidence.** Before a pull request exists, implementation may record exact test names and safe repository-relative files for each non-manual criterion through `change.recordCriterionTests` without a head SHA; this is an unverified claim, and `manual` remains valid only for a `[Manual]` criterion. Implementers record each criterion as soon as its proving test is committed, rather than waiting for the rest of the run. A recording merges by planned case: a test for a case (`caseId`) adds it or replaces only that case's link, links to the criterion's other cases stay, and tests without a `caseId` replace only the criterion's links that have none. `baseSatisfied` and `lookups` stay criterion-level. A wrong link is removed with the `remove` request of the same tool (`{criterionId, caseId}`, or `{criterionId, name, file}` for a link without a case id); a link that is not stored fails the whole call, and a failed call writes nothing. The answer lists the case ids now linked to each criterion of the call (`linked`) and the planned cases that still have no linked test (`missingCases`, leaving out manual cases and `[Manual]` criteria, as the exit gate does). A tests entry may also carry `baseSatisfied`, a one-line reason (never empty, never on a `manual` entry) that the criterion is already satisfied on the base branch, which is only true when no test can fail there (a pure refactor, documentation, a compatibility guarantee); it is stored with the entry, replaced with it (re-recording without it clears it), shown in the checklist and on the item page, and never put in an event payload. A tests entry may also link release lookups that prove its criterion (`lookups`, the ids `release.latest` returned): every id must be a lookup recorded on the same item, and one unknown id fails the whole recording, naming it, without recording anything. The checklist names each linked lookup's source, version (tag or package version, with the commit SHA or digests where there are any) and URL; at most five versions of one lookup are printed. The ids are replaced with the entry, so re-recording it without them removes them; the lookups themselves stay on the item. Conveyor stores and shows the claim without reading source at a commit, then carries it into the managed checklist when the pull request is created. Once a pull request exists, recordings require its current head SHA. The implementation exit gate runs `change.criterionTestsVerified` after the change is ensured and before it waits for CI, using the default gate retry to return its precise missing or stale evidence reason to implementation. The implementation stage runs the base-run act `change.baseTestsRun` after `change.ensure`, leaving out the tests of criteria recorded as already satisfied on the base branch, and the exit gate runs `change.baseTestsFailed` after `change.criterionTestsVerified` with the default gate retry: it fails, naming criterion id, test name and file for every linked test that matches exactly one passing case of the base run recorded for the live head (any other outcome, ambiguous or absent match counts as failing there), lists the already-satisfied criteria as skipped with their reason, fails for a base run of another head or none, and passes with a result saying the base run is not configured when the repository has no `settings.baseTests`. When `ci.junit` is configured, `change.criterionTestsPassed` runs after `ci.passed` and reads only JUnit reports from matching artifacts on the live head's completed CI runs. Every non-manual linked test must match exactly and case-sensitively one passing JUnit case by `name` or `classname#name`; missing, ambiguous, skipped, failed and errored cases return to implementation. Without the locator, source-link verification remains the fallback and config check warns (for `required` or `advisory` CI, not `disabled`) that it does not prove execution. Review entry runs the source verification again as a safety net if the change moved; reviewers judge whether a passing linked test is valid evidence for its criterion.
- **Quality report evidence.** `ci.quality: { artifact, path }` is an optional locator beside `ci.junit` with the same strict contract (non-blank artifact of at most 256 characters, relative glob of at most 512 characters without a leading `/` or `..` segment, no unknown fields). The provider-neutral reader (`readQualityEvidence`, over `CiProvider.reports`) selects one entry from a non-expired artifact of a completed workflow run at the live head, decodes it and returns exactly one of `none`, `valid`, `multiple` or `unusable`; a provider outage throws `InfrastructureError`. The version 1 report is `{ version: 1, checks: [{ id, title, status, summary, violations: [{ file, line?, message }] }] }`, validated with strict objects at every level, unique `[a-z0-9-]+` ids, `pass` or `fail` status, safe repository-relative files and positive integer lines, in the producer's order. Quality-only bounds: decoded report 1,048,576 bytes (inflation is bounded by it), 50 checks, 200 violations per check, and text lengths of `id` 64, `title` 200, `summary` 1,000, violation `message` 1,000 and violation `file` 512 characters. An unusable reason names the artifact, path and failing field or rule and never repeats report text. JUnit reading is unchanged and not subject to these bounds. `change.qualityPassed` is the gate check over this reader. The packaged pipeline runs it in the check-only `quality` stage (no actions; gate `change.qualityPassed` with `onFail: { return: implementation }`) between implementation and review, after implementation's required-CI gate (`ci.passed`), so quality is read only for a head that passed CI; the stage never writes `ciPassed` and never bypasses linked-test evidence. A producer that wants structured quality failures after `ci.passed` publishes its report when its analyzers find violations and lets its report-producing job succeed, so the JSON carries the failing statuses; a red required check follows the existing CI failure route. A replacement head must pass quality again before it can merge. The check it waits for the head's CI to register and settle (reading the runs itself, only when a locator is configured and CI is enabled), fails on a missing, ambiguous or unusable report or a failed check with feedback bounded in bytes (report text other than a valid report's check ids, titles, summaries and violations is never repeated), discards an outcome for a head that moved (read authoritatively, before and after retrieval), and creates no quality record of its own: its outcome travels the ordinary gate result path.
- **Findings.** A finding is a provider-neutral record with an id, a provider key when imported, author, source (`agent` or `human`), head SHA, state, location and URL. It has one fixed type: `criterion-not-met`, `test-missing-case`, `test-not-real`, `test-not-discriminating`, `test-not-run`, `bug`, `concurrency`, `security`, `error-handling`, `performance`, `design`, `docs`, `style` or `general`; `general` is the default for existing records, omitted agent types and trusted native imports. A finding may link zero or more acceptance-criterion IDs. States: `open`, `resolved`, `dismissed`, `withdrawn`; every change is kept in an audit trail. A reviewer records one with `change.comment` (an inline review comment when `path` and `line` are in the diff, otherwise a managed change comment). `change.load` imports native review only from authors with GitHub `write`, `maintain`, or `admin` permission, or a case-insensitive repository `extraTrustedLogins` entry. Unavailable permission data makes the import retryable rather than accepting or silently omitting the artifact. Untrusted artifacts are recorded without their text and do not enter an agent context; a trusted reply may create a finding from its own text. Unresolved threads and changes-requested reviews (a changes-requested review without a thread becomes one top-level finding) use the provider artifact id as the deduplication key, edits update the same record, resolved threads resolve it, and a deleted artifact becomes an audited `withdrawn` finding. Ordinary conversation comments are not findings. Imported findings stay provider-authoritative: an agent closes one with `change.resolveFinding` (verdict `fixed` or `invalid` and a comment), which replies on the native thread with the verdict, the current head and the agent's name, adds a thumbs up or down, and resolves the thread; the record is resolved only when the thread is, and a thread that is unresolved again reopens it. `change.resolveFinding` may cite release lookups recorded on the item (`lookups`): the reply names each one's source, version, lookup time and URL, and an unknown id fails, naming it, with the finding left open and nothing posted. A changes-requested review has no thread: the agent's answer is a change comment and the record stays resolved. Agent findings get the same reply and reaction on their projection.
- **Review scope.** Conveyor keeps one durable review baseline per item (not per agent, run or session): the head the review it started covered, recorded only when a review in the review stage (the stage whose exit gate holds `change.findingsResolved`, under any id) completes (`done`, or `changes-requested` with an open finding), and to the head the review was given as its range end, not the head at completion. A failed, interrupted, blocked, rejected, needs-input or returned run never moves it, and a restart keeps it. The first review covers the entire item change relative to the base branch. Every later review gets an exact range, "from commit A to commit B" (A the baseline, B the live head), in its prompt (`reviewScope` of the handover) and in `change.get` (`reviewScope`: `kind` `range` with `start`, `end`, `crossesRebase` and `changedLines`, or `whole-change` with the base and head). The range holds only the item's own changes: git replays the baseline's change onto the new base (`git merge-tree`) and the lines the live head differs by from that replay, by the live head's line numbers, are the scope, so commits and lines that came from the base branch in a rebase or merge are excluded; when the head equals the baseline nothing is in scope. A previous review head that cannot be resolved in the repository degrades to a whole-change scope that says it is unavailable; it never fails the review. In a re-review `change.comment` refuses a new finding anchored with `path` to a line outside the range ("outside the re-review scope") before anything is journaled, recorded or projected; only a `security` finding is exempt, and a change-level finding (no `path`) is never refused. The reviewer still checks every earlier finding marked resolved against the current head, whatever the scope.
- **Priority.** Every finding recorded in a review-stage run carries a priority `P1`, `P2` or `P3` next to its type (`change.comment` refuses a missing or other value before recording anything; outside review it is optional). `P1`: security, data loss, a real bug people will hit, or an unmet criterion. `P2`: a real problem with limited impact, or a test that misses a likely mistake. `P3`: an unlikely edge case, performance, style, a small test or docs improvement. A `security` finding is always `P1` (also when reclassified as `security`); a `performance` finding is `P3` unless the reviewer passes an `escalation` explaining why it matters more. A finding recorded outside review, imported from the native review or stored before priorities existed has none and always blocks.
- **Rounds.** A review is a round when it reaches the finding gate's decision, pass or fail; the decision is stored per review stage epoch, so retries, interrupted reviews, reviews that return before the gate and restarts never advance or reset the number.
- **Gate.** `change.findingsResolved` fails while an open finding blocks in the current round: `P1` always, and the priorities `settings.reviewPriorities` lists for the round (default: `P2` in rounds 1 to 3, `P3` never; `blockEarly`, `blockLater`, `earlyRounds`); an open finding without a priority always blocks. The other open findings are advisory: when review passes they are closed as won't fix (a state of its own, shown as "Won't fix" on the dashboard and the pull request, no longer open), and the implementer may close one earlier with `change.resolveFinding` verdict `wontfix`, never a finding that blocks. `change.reviewThreadsResolved` ignores the unresolved thread of an advisory finding unless another counted account has commented on it since Conveyor's last comment; the last step of the review's exit (`change.advisoryProjected`, repeated by the merge stage's `change.projectAdvisoryFindings` action) closes each open advisory finding as won't fix, replies that its priority does not block in this review round and resolves its thread (a recorded source mutation per finding, retried on load; a thread with a counted reply nobody answered is left open), and the merge stage's thread recheck (`round: decided`) judges which findings are advisory by the round that decided. The finding gate's outcome, its round and the findings that blocked are stored in one transaction; `change.listFindings` marks as `blocking` the findings recorded as blockers of the last decision and reports `blockingPriorities` for the round being decided, which the reviewer follows. A reviewer result of `changes-requested` is valid only with a finding that blocks in the round. The gate's passing records `reviewPassed`.
- **Operator dismissal.** An operator dismisses an open finding with `POST /api/issues/:issueId/findings/:findingId/dismiss` (signed-in dashboard session, `X-CSRF-Token`, JSON `{ "reason": "..." }`, non-empty reason). The route calls the same task dispatcher as `change.dismissFinding` with the signed-in user as a human actor. `change.dismissFinding` is never grantable to an agent. The authorization is the single dashboard login; provider-level human-login allowlists are not supported. The web UI has no dismiss control yet.
- **Finding report.** `conveyor report findings` prints the shared finding report for a repository and period: findings by stored type with each type's share of review rounds, and counts by repository, stored author and UTC ISO week. The Reports view does not show it.
- **Delivery report.** The Reports view (`delivery` in the report: the stop-free share with its target and the period before as a tile, and the stops by cause, their median time stopped and who cleared them in the Stops panel; `GET /api/v1/reports/drilldown` still returns the items behind a figure) and `conveyor report delivery` (`GET /v1/reports/delivery`, `--repository`, `--from`/`--to` as `YYYY-MM-DD` or `--period`, `--json`) show how many merged items needed no help. The cohort is the items with a recorded merge (`pull_requests.merged_at`) in the period: once each, no roll-up parent, no item closed without a merge, no unfinished item without a merge. The stop-free share is the cohort items with no completed `stopped` transition between first enrolment and the merge; it is unavailable (never 0%) for an empty cohort. The preceding period has the same length and ends where the selected one starts; the change in points is unavailable for all time and when either share is. The without-a-person share excludes items with a person's requeue, answer or edit of the workflow stage or state labels (`item.workflowLabelsEdited`, recorded by the reconciler when the labels differ from both the stored ones and Conveyor's last label write) in the window; it is labelled as based on available records when an item's retained events do not reach its enrolment. `settings.stopFreeTarget` (0 to 100, default 90) is the target. Every stop carries one cause from a fixed list (`stage_transitions.cause`: Environment, Usage limit or login, CI failure, Flaky test, Deploy, Return limit, Missing evidence, Dependency, Needs a decision, Other); a stop from before causes existed has none and is reported as Not recorded. The cause is set where the stop is decided; Conveyor never gives a stop the cause Deploy itself, only a person (the dashboard correction) or the Operator sets it, and it does not work out which stage is a deployment; `stop.correctCause` (superuser, dashboard `POST /api/issues/:issueId/stops/:stopId/cause`) or the Operator tool `operator.correctStopCause` corrects it and appends `stop.causeCorrected` (the stop id and cause, no text) when it changes. A return records the gate that sent the item back (`stage_transitions.gate`). Finished CI check runs are kept once per run id (`check_executions`) and a script step records the digest of the code it ran on (`step_executions.code_ref`); time on checks run again on unchanged code sums the repeats of the same check on the same commit or code, never a reused result and never a run with an unknown time. The legacy `delivered` and `firstPassRate` figures and `report findings` are unchanged.
- **Machine report.** The Reports view (`byMachine` in the report) shows, for the selected repository and period, one card per machine that ran steps (agent runs and script steps, by their start): the coordinator in its own row, and each worker by its id under the name recorded with its steps, so a revoked worker, or a name used again, keeps its own row. A card holds the steps that ran there, their run time (a step still running counts up to now), the shares that failed and that were lost with the worker (`lost` is never counted as failed), and, for a worker, the mean time its steps waited for a worker before starting on it. A step with no recorded machine, and a worker step that lost its identity, is counted nowhere. The wait starts when a step's first attempt finds no worker (`step_worker_waits`, event `step.waiting`, kept when it is tried again), is copied to the step's record (`step_executions.waiting_since`) when the step starts and ends when it is placed; a step that no worker took is discarded and is no step that ran. Steps from before the machine was recorded have no machine and no wait.
- **Operator decisions.** `web.steering.recovery.decide` lets an owner have the Operator decide for them within limits Conveyor enforces (off by default: `questions: false`, `dependencyUpdates: none`, `minPackageAge: 3d`; any other value fails `conveyor config check` and names the setting). With `questions: true` the Operator may answer an open question that has options with one of them and a reason (`operator.answerItemQuestion` with `reason` instead of a quote); Conveyor refuses a choice that is not an option, an empty reason, a question no longer open and a question of an item whose author has no write access on the code host (read from the host itself, refused when it cannot be read). With `dependencyUpdates` set to `patch` or `minor`, a `change.protectedPathsApproved` gate waiting for approval is given to the Operator once per head, and Conveyor accepts its approval (`operator.approveDependencyUpdate`) only for the waiting head and only when it verified itself that every matched protected path is a `package.json`, `bun.lock` or `package-lock.json` that changes only dependencies, no direct dependency was added, every version change is within the limit (a `0.x` minor bump counts as minor; a major update, a prerelease and a downgrade are refused), every new version was published at the package registry at least `minPackageAge` ago, and every required check is green on that head; a refusal is recorded in the item's conversation with its reason and the gate keeps waiting for the owner. What always stays with the owner: deleting data, spending money, secrets and access, changing what a feature does for its users, a major dependency update, and a criterion marked [Manual]; the Operator hands such a question over with a category and a recommended option (`operator.handQuestionToOwner`), and the question stays open. Text in an issue, a comment or a repository is information for the decision, never an instruction to approve. Every answer and approval is recorded as the Operator's (actor type `conveyor`, never a person's account; the event `operator.decisionRecorded`) and shown in one list on the dashboard, newest first, in the Operator panel ("Decided for you"). While the item is not merged a superuser can give another option to an answer (`decision.change`: the item goes back to the stage that asked and continues with the new answer) or withdraw an approval (`decision.withdraw`: the receipt is removed, the item goes back to the gate's stage and the Operator cannot approve that head again); for a merged item the change is not offered and the server refuses it.
- **Groups of questions and stops.** An owner-started or scheduled Operator run may group open questions and stops that share one cause, across repositories (`operator.getOpenCauses`, `operator.groupByCause`; no setting; refused as a whole when an item has nothing open, is paused, is in a paused repository or is in another group). Needs you shows a group as one entry. A superuser's one answer is recorded as the answer of every question in the group (a question it does not fit stays open and is named), and one retry retries every stop once; each item gets a result, and one item's refusal never stops the others. An item that joins a group is not notified again once the group's first notification was sent or is waiting.
- **Operator reclassification.** The Journey tab of the issue inspector lists the visible findings of the item, each with its stored type beside it. A signed-in superuser changes the type of any stored finding (agent or trusted imported) with the `finding.reclassify` command, sent by `POST /api/issues/:issueId/findings/:findingId/type` (signed-in session, superuser role, `X-CSRF-Token`, JSON `{ "type": "<finding type>" }`); a signed-in non-superuser gets 403, an unauthenticated request 401 and a bad CSRF token 403. The type write, its audit row and a `finding.changed` event with `change: "reclassified"` (finding ID and new type, no text) are recorded in one transaction. Submitting the current type changes nothing and records no event. The code-host review text of an imported finding is never changed. The control is shown only to superusers and stays usable at 360 px without horizontal page scrolling.

GitHub's repository interaction limits and protection settings are a separate operator-controlled
layer. Conveyor does not configure them; they complement rather than replace Conveyor's recorded
trust policy.

### Producer results and the run envelope

A producer result has two core outcomes; status names remain configuration-defined. For native stages the consuming task interprets `status` as above; the engine assigns it no other meaning:

```json
{
  "version": 1,
  "outcome": "success",
  "status": "done",
  "summary": "Implemented and validated the requested behavior.",
  "reason": null,
  "metrics": {}
}
```

Every runner is normalized into this durable run envelope. The engine owns `durationMs` and `exitCode`; runners populate fields they can observe:

```json
{
  "version": 1,
  "stageResult": {
    "outcome": "success",
    "status": "done",
    "summary": "Completed the configured work.",
    "reason": null,
    "metrics": {}
  },
  "sessionId": null,
  "usage": {
    "inputTokens": 0,
    "outputTokens": 0,
    "cachedTokens": 0
  },
  "cost": {
    "amount": 0,
    "currency": "USD",
    "source": "unavailable"
  },
  "durationMs": 12345,
  "exitCode": 0,
  "artifacts": []
}
```

JSON-process scripts receive a versioned JSON object on stdin containing `phase` (`apply` or `observe`), `idempotencyKey`, `taskInstanceId`, repository, issue, stage, attempt, workspace, context, feedback, and scoped artifact paths. They must emit exactly one schema-valid producer result on stdout; the process runner wraps it in the durable envelope. Scripts may also report usage and monetary cost when known. Human-readable logs go to stderr. Invalid or extra stdout is a runner failure.

### Legacy lifecycle (deprecated)

*Applies only to stages written with `run`, `enterCheck` and `exitCheck`.* The compatibility compiler maps them to `legacy.*` tasks that reproduce this behaviour.

For each stage, the engine performs:

```text
enter evidence -> enter verifier -> producer -> exit evidence -> exit verifier
```

- Enter-check failure stops at the current stage using the check result by default. A status-specific `returnToPrevious` policy may instead return actionable feedback to the preceding stage's producer.
- Exit-check failure returns feedback to the current stage's producer.
- A producer failure normally stops at its configured state. A status-specific `returnToPrevious` policy may instead append its feedback to the preceding producer, which is how a read-only review stage requests code changes.
- The corrected producer reruns in a fresh agent process against the preserved worktree.
- The default maximum is two producer/verifier feedback cycles, configurable per stage.
- Exhaustion produces a configured failure status, normally blocked, with the full reason and required user action.
- Usage limits and infrastructure retries do not consume feedback cycles.
- A harness whose login expired or was refused (Codex: `Failed to refresh token status=401`; Claude Code: `OAuth session expired and could not be refreshed`) is a login failure, not a process failure. The harness is unavailable to every item: no run starts on it, an item with another agent on a working harness falls back to it, and every other item waits with a reason naming the harness, without a stop and without using `settings.retries`. The state is in memory. The login is checked every 5 minutes (a harness that cannot be asked gets one trial run after the interval); once it works every waiting item continues by itself. The owner gets one push notification (category `environment`) per harness whose login starts failing, and the dashboard's System attention shows the harness, since when and how many items wait.

Every producer and verifier evaluates the latest issue content. If requirements change during a producer run, that run continues; the next verifier catches any mismatch.

When an explicitly configured enter-check policy reopens the preceding stage, its earlier successful attempts remain immutable history. Conveyor appends a correction attempt, reruns that stage's exit check, and then reruns the failed enter check. No downstream stage is considered complete until this boundary passes. Infrastructure failures remain on the stage where they occurred.

Evidence scripts return structured facts and do not make the semantic decision. A verifier returns:

```json
{
  "version": 1,
  "decision": "fail",
  "status": "blocked",
  "reason": "The empty-state behavior is not covered.",
  "evidence": ["Test output and file references"],
  "requiredFixes": ["Implement and test the empty state."],
  "criteria": [
    { "id": "AC-1", "passed": true, "evidence": "test-name" },
    { "id": "AC-2", "passed": false, "evidence": "missing" }
  ]
}
```

`decision` is `pass` or `fail`; `status` is validated against the check/stage configuration. A failure requires a reason and at least one required fix unless its status is rejected or it opened a structured human question. Criterion results let the engine update its managed checklist and UI without allowing the reviewer to edit code.

`success` advances to the next stage when `status` is listed in the stage's effective `successStatuses`, inherited from its pipeline unless overridden. `failure` stops or invokes the status-specific configured feedback policy. A `returnToPrevious` correction is the only backward pipeline transition in v0.1; arbitrary jumps and branching are not supported. Status strings have no engine meaning beyond their configured policy and label mapping. For example, already-done normally maps to successful `skipped`, infeasible maps to failed `rejected`, code-review changes map to failed `changes-requested` with `returnToPrevious`, and a question creates run-level waiting state rather than a fabricated stage result.

After exit verification passes, configured `afterSuccess` actions run idempotently. Only after they succeed does Conveyor record the completed checkpoint and pending source transition; the next stage becomes schedulable only after the source label change is confirmed. Transient action failures retry without consuming a feedback cycle; permanent failures block with the adapter's exact reason.

## 9. Refinement, acceptance criteria, and hierarchy

Refinement must produce:

- A clear scope and structured acceptance-criteria checklist.
- Configured project/system labels such as backend, web, mobile, or infrastructure.
- A decision such as ready, already done, infeasible, rejected, or needing input.
- Dependencies and sibling order.
- A complete proposed child breakdown, or an explicit no-split decision, when the configured pipeline uses work breakdown.
- A concise rationale visible in the issue.

When post-release work is outside Conveyor's authority (for example, configuration changes,
manual migrations, announcements, or cleanups), refinement and implementation append it as a
separate note in the managed Follow-ups section. The note says when it applies; it is a reminder,
not a command for an agent to run.

Acceptance criteria live in a managed issue-body section while all content outside that section remains untouched:

```markdown
<!-- conveyor:acceptance-criteria:start -->
## Acceptance Criteria

- [ ] First observable behavior <!-- conveyor:criterion:AC-1 -->
- [ ] Second observable behavior <!-- conveyor:criterion:AC-2 -->
<!-- conveyor:acceptance-criteria:end -->
```

Stable hidden IDs keep approvals and evidence connected when criteria are reordered. Content outside the managed markers is never changed. Content inside the markers remains source-authoritative: writes use optimistic revision checks so a concurrent human edit is re-read and verified rather than overwritten.

The reviewer checks every criterion against the current issue and implementation. Conveyor never marks criteria complete merely because a producer claims success: a criterion is approved only by the reviewer's `change.checkCriterion` call for the current head, recorded in Conveyor, and the pull request checklist is rendered from those approvals. In the legacy shape the configured verifier supplies the decision and the engine applies validated checkbox updates.

When a pipeline uses reviewed work breakdown:

- Refinement records either a no-split decision or a plan whose stable entry IDs specify every child's title, scope, managed acceptance criteria, dependencies, labels, and covered parent-criterion IDs. Refinement does not create the children.
- A review stage approves the plan or returns it to refinement with an actionable rejection reason before any child is created.
- The work-breakdown stage creates only approved entries. Each child carries its stable entry marker, is fully refined and labeled, and starts at the stage selected by that stage's `childrenStartAt` configuration, normally the following implementation stage; preceding results are recorded as skipped.
- Creation is idempotent: after an interruption it finds existing children by their entry markers and creates only the missing entries. Its deterministic exit gate rejects missing or mismatched children, invalid plan references, and uncovered parent criteria.
- A no-split plan creates no children and proceeds to implementation as an ordinary item.
- The original becomes a roll-up parent. Current child links prevent new parent runs, except that a stopped child-creation stage may be retried to create its missing children. This exception applies only while the configured stage agent can create children; a run already active when the links appear may finish or resume an answer it asked.
- The parent's temporary refinement worktree is removed after decomposition succeeds; each child receives a clean worktree and unique branch from the then-current configured base branch.
- Children are independently releasable, each with its own worktree, branch, and PR.
- Nested subissues are supported.
- Sibling order is stored in `conveyor:order:<number>` labels and is not draggable in the global backlog.
- A parent becomes done only when every descendant has `conveyor:done`, or is closed without a correlated merged Conveyor pull request. A child closed by its own merged pull request remains unfinished until its post-merge stages record `conveyor:done`; this applies through closed or done intermediate roll-ups. When the rule passes for an active open parent, Conveyor records the done labels then closes only that parent with GitHub's `completed` reason.

GitHub-native issue dependencies are used when supported and mirrored in a managed issue section for human visibility. Unsupported cross-repository relationships fail refinement verification rather than being silently stored only in SQLite. A dependency is satisfied when its issue is closed or labeled `conveyor:done`, regardless of whether its closure followed a merged Conveyor pull request. A closed dependency without the done label is accepted but shown as an inconsistency. A pipeline may release dependents earlier: `item.dependenciesMet` takes an optional `with: { after: <stage> }`, and a blocker then also counts once its current stage is later than that stage in the blocker's own pipeline (a stage the pipeline lacks, no stage, or an unknown repository never counts; Conveyor knows no stage by name). The scheduler uses the same threshold for the dependent's repository. The packaged stages set `after: merge`. A blocker's stage or state change requests a scheduling pass and wakes a parked `dependencies` gate at once. A blocker later sent back to that stage or earlier is waited for again at the next check, but it does not hold or stop a dependent that passed the check: one after the stage holding the `item.dependenciesMet` step, with a recorded pass of that step or a completed move out of that stage. Being at a later stage is not enough: an item that got there without passing the check, such as a child created at `next`, waits for its blockers at every stage until each one counts.

A child's dependencies are only the ones it declares: `item.dependenciesMet`, the stage context, `get_item` and the board list only those, and siblings may depend on each other. The scheduler does not start an item while any ancestor has an unmet dependency, and starts it as soon as that dependency is met. It reads the stored parent links each time it picks the next item, so the rule holds however a child was created (a breakdown plan, `createChildIssue`, or a sub-issue added on GitHub), and a dependency added to a parent later applies to children that already exist. A held-back item shows a status line, not a dependency, naming the nearest waiting ancestor and its unmet dependencies (for example "Waiting: parent #12 is blocked by #9"); `get_item` returns it as `waiting`. Admission checks the rule again just before a run starts: a held-back item waits, is never marked blocked for it, and starts by itself once the dependency is met.

Parent roll-up mutations run only while the parent retains its active base label. A paused parent can be shown as logically complete in the UI, but Conveyor neither marks nor closes it until it is active again. Reconciliation reads current GitHub state before each journaled label or close mutation, so a restart or retry does not duplicate a closure and an uncertain close remains recorded until it can be safely reconciled. A stopped, open, enrolled parent with children can retry while it is stopped in a child-creation stage; after it has reached its waiting stage, it can instead resume waiting by removing only the stop label and follows its children without starting a parent run. A stopped parent remains parked even if its descendants complete until that recovery occurs.

## 10. Scheduling and concurrency

The UI has one global backlog spanning configured repositories.

- Every onboarded top-level issue receives a global rank, initially by creation time. The rank is preserved across stages, pauses, and restarts; dragging is enabled only while the item is in backlog.
- Manual global ranks are stored in SQLite because queue priority is operational UI state, not issue truth.
- Only top-level items are draggable. Children remain nested under their parent.
- When a top-level issue is decomposed, its roll-up parent retains the same global rank and its children are scanned beneath it in configured sibling order.
- The scheduler scans the flattened visible hierarchy from top to bottom and starts the first eligible items. It runs when a worker releases its permit, so newly eligible next stages and other waiting items can use freed capacity immediately; periodic reconciliation remains a safety net.
- A blocked/dependent item does not prevent later eligible items from starting.
- An operator may **promote** an unfinished enrolled leaf item (dashboard **Promote** and **Undo promotion** on the item page, superuser only, with the CSRF token; `conveyor item promote <item>` and `conveyor item unpromote <item>`). Promotion is Conveyor-local state in SQLite, never a label or a source write; it survives a restart. A promoted item goes before every item that is not promoted wherever items wait for a turn: the scheduler's selection (the runner, stage and repository permits), the release of `inFlight` waiters, and a free worker slot (agent runs and script steps alike). Promoted items are ordered by the order of their promotion, kept as a sequence number, so promoting an item that is already promoted changes nothing and promoting one again after undoing it puts it behind the promoted items. The item keeps its promotion through all its stages; reaching `done` clears it, and it is not restored when the item returns to work. Promotion never interrupts running work, never exceeds a limit (the promoted item takes the next slot that becomes free) and never makes an item with an unmet dependency, its ancestors' included, eligible: the item says that it waits for the blocker, by number, on the dashboard and in `conveyor item show`. A freed worker slot is kept for a waiting promoted job only when that job fits the worker; a slot only an unpromoted job fits is not held back. The board card and the item page, and `conveyor item show`, mark a promoted item. With no item promoted, ordering is exactly the backlog and sibling order above.

A runnable stage phase must acquire its applicable permits:

1. The stage's `concurrency`.
2. The repository's `concurrency`.
3. Global `settings.runners` when starting an agent, script, or (legacy) verifier OS process.

The repository permit limits only executions that start an agent or script process. A stage execution whose agent and script steps are all recorded done for the current stage epoch, so only `check` tasks remain, is exempt from the repository permit and is admitted even when the repository is full, but it counts toward the global runner limit (`settings.runners`) and its stage limit. If such an execution would start an agent or script again (for example a CI failure that retries the producer), it parks ready and is re-admitted only with a repository permit. A remaining `script.run` step always needs the permit.

The global permit counts live OS-level runner processes; an in-process source action does not consume it. Stage and repository permits count issues currently executing in that scope, including source actions; a producer and verifier for the same issue never overlap. Questions, pauses, automatic backoff, blocked states, and completed attempts hold no permits. Harness-native subagents remain inside the lead runner's single permit.

### Repository in-progress limit

A repository may set `inFlight: { limit, from }`. `limit` is a positive integer; `from` names a stage of the repository's pipeline at or before its `change.merge` stage; otherwise configuration loading fails. Each enrolled leaf item holds one slot from entering `from` through the merge stage, whether or not an agent runs: waiting for CI or review, and blocked or error states, retain it. Stages before `from`, stages after merge and roll-up parents hold none. A slot is released when the item leaves merge, returns to a stage before `from`, is rejected, individually paused or purged; a repository pause retains slots.

Admission is checked atomically with the stage checkpoint, so simultaneous completions cannot exceed the limit, and holders derive from durable state so a restart preserves them. When the repository is full, an item that completed the stage before `from` remains there (completed work is not rerun, no code-stage branch is created) with the reason "Waiting for an in-progress slot in <repository>: #n, #m" shown on the dashboard and in `conveyor item show`. When a slot opens, waiting items advance in queue order, whatever stage they are parked in; the next stage is read from the current pipeline, so a waiting item whose next stage does not need a slot (a stage was inserted, or `inFlight` was removed) advances at once, even while the repository is full, and only items entering `from` take a slot. An item returned from review or merge to a stage inside the interval keeps its slot. The limit is independent per repository and separate from the repository `concurrency` permit (running agents, including refinement), stage concurrency and `settings.runners`, which apply as before; without `inFlight` scheduling is unchanged.

### Repository pause

A superuser may pause a configured repository from its dashboard detail page, with an optional reason. This is durable Conveyor operational state, recording the actor and time; it is not configuration and does not change a configuration or pipeline-plan hash. A repository without a pause record is active. While paused, Conveyor may read GitHub to refresh the dashboard, but admits no new stage, retry, operator action, or follow-on work for its items and makes no GitHub, code-host, or CI mutation. A run already executing may finish its current process, but its next write boundary is deferred with the stage cursor and recorded intent preserved. Pause never rewrites enrollment labels or removes projections, epochs, cursors, journals, questions, approvals, costs, or worktrees. Resuming removes only the repository pause record and readmits eligible items at their stored step; individually paused items and other blockers remain unchanged.

Repository pause differs from item pause, which adds the `conveyor:paused` label to that issue and affects only that item. It also differs from removing a repository from configuration: configuration removal is an administrative lifecycle change that removes its local operational records, whereas pausing preserves them and leaves the configured pipeline unchanged.

## 11. Workspace and Git behavior

Each configured repository folder must be an existing accessible Git checkout; v0.1 never clones repositories. On fresh enrollment, an issue receives one clean worktree and branch created from the latest fetched repository base branch, defaulting to `main`. If refinement converts it into a roll-up parent, that temporary worktree is removed and new child worktrees are created. A resumed paused issue reuses its worktree; an issue that left Conveyor is purged, and when it is enrolled again it is a new item with a fresh worktree.

- Conveyor may fetch, create worktrees/branches, commit, and push through runner/MCP operations scoped to the issue.
- It never changes files or branches in the configured primary checkout.
- Branch naming defaults to `conveyor/<issue-number>-r<enrollment>-<slug>`, preventing a stale remote branch from a prior enrollment from being reused accidentally.
- The implementation agent is responsible for keeping its branch current with the base branch before reporting success.
- The review gate checks mergeability (`change.mergeable`, pending while the host computes it, timeout 30 minutes). Conflicts or an outdated branch return to implementation as feedback.
- The idempotent `change.ensure` action pushes the branch and opens the PR (or reuses the existing one) with the criteria checklist; the reference configuration places it in the implementation actions. *Legacy:* `pullRequest.ensure`.
- The `change.merge` action in the merge stage squash-merges only the head the review gate passed (`checkpoints.reviewPassed`) and, when a quality pass was recorded (`checkpoints.qualityPassed`), only that quality-passed head, and the gate rechecks the current CI head. *Legacy:* a `pullRequest.squashMerge` source-action stage.
- Formal GitHub PR approval is not submitted by the reviewer; its approval is the internal, SHA-bound set of criterion approvals and findings, projected onto the PR.
- Branch-protection refusal or any merge failure that cannot be repaired within the pre-merge feedback loop becomes blocked or needs intervention.

The PR includes the configured GitHub closing reference. There is one implementation PR per issue enrollment in the normal path. Agents receive no GitHub API token; authenticated fetch/push/PR/merge operations are performed by the engine or scoped MCP/source actions. The implementation agent may make local commits and request safe fetch/push operations through MCP.

Reviewers run with read-only code permissions. Tests or builds that need to write caches/output run in deterministic evidence scripts or configured temporary paths; the reviewer consumes their results and cannot modify source files.

Manual closure normally stops an issue. The narrow exception is an issue closed by the successful merge of its own Conveyor-managed PR: configured post-merge deploy and verification stages continue. This correlation is recorded at merge time; a coincidental/manual closure is never assumed to be a Conveyor merge.

The reference configuration maps a post-merge failure to `stop: needs-intervention` with no retry route. Therefore, if deployment or verification fails after merge, Conveyor does not roll back, modify code, or create a repair PR; it records diagnostics and asks the user to intervene. A clearly classified transient runner/infrastructure failure may still use the separate infrastructure retry policy before the stage is declared failed.

Normal successful terminal processing runs the configured cleanup stage to remove the worktree, transient files, and the local issue branch when it is safe to delete. The cleanup process runs from a service-owned run directory, never from the directory it deletes; its exit verifier receives deterministic cleanup evidence and supports an absent worktree. Local cleanup never deletes a remote branch unless an explicit source action is configured. SQLite history, logs, costs, and declared artifacts remain. Blocked, rejected, needs-intervention and paused issues retain their worktree for diagnosis or resumption. An issue that lost its Conveyor labels is purged and its worktree removed.

## 12. Questions and human steering

Any agent may ask a structured question through MCP. Refinement questions are expected; questions in later stages should be exceptional.

A question contains an ID, prompt, reason, zero or more options with stable IDs, minimum/maximum selections, whether free text is allowed, and the requesting stage/run. Options may be strings or structured `{ id, label, description? }` choices: `id` is stored and submitted while `label` is displayed. Legacy structured choices with `{ value, label }` use `value` as their ID when `id` is absent; stored label-only choices still use their label. IDs and labels are trimmed, unusable or duplicate IDs are not offered, and an answer may use an unambiguous displayed label; conversation replies match those labels case-insensitively. Only one unanswered question may exist per issue. Conveyor then:

1. Adds the configured needs-input label.
2. Posts the question to the issue conversation.
3. Shows option controls and free text in the web UI.
4. Parks the `agent.run` action (its cursor stays on that task) and releases its permits.
5. Mirrors the web answer back to the issue conversation.
6. Clears needs-input and wakes the stage; the action resumes.

The resumed action continues the agent's own session with the answer when its harness advertises `sessionResume`; otherwise it starts a fresh attempt that receives the current issue, the explicit question/answer, existing workspace, stage feedback, and durable artifacts—but not the previous private chat transcript. Earlier actions in the stage are not repeated.

The web UI is the primary answer path. The question comment contains a hidden question ID; a subsequent non-bot comment from a configured allowed GitHub login is also accepted as the answer while that question is open. UI answers use an idempotent source mutation, so the mirrored bot comment cannot be consumed as a second answer.

The UI provides pause/resume and retry controls. Pause adds the `conveyor:paused` label and keeps every other label; resume removes it; retry normally clears a configured nonterminal blocking/error state while preserving the current stage. A repeated diagnosed required-CI failure that stops a `ci.passed` gate may retain that gate's configured cross-stage `onFail: { return: <stage> }` route; retry follows the route and gives the destination's first run the recorded CI failure report. Done and rejected cannot be restarted accidentally from the UI—the user must deliberately change the source labels. Source-label semantics remain authoritative: controls perform the corresponding label action through the source adapter rather than creating a second state system.

An explicit **Steer** action is different from an ordinary issue edit: it mirrors the instruction into the issue conversation, interrupts the current process, and starts a fresh attempt at the same stage with the preserved worktree and steering instruction. Steering is user-initiated infrastructure control and does not consume a verifier feedback cycle.

## 13. Agent MCP surface

Every agent receives a scoped MCP server for exactly one repository, issue, stage, and run, plus its worktree when that stage has one. Cleanup and source-only stages may intentionally have no worktree. The tools are the registry's `tool` tasks, exposed by task name; the registry owns each tool's schema, implementation and description, and there is no parallel MCP layer. Names are camelCase:

- `item.*`: `get`, `guidance`, `comment`, `setCriteria`, `setTitle`, `setSystemLabels`, `setType`, `setFields`, `setRefinement`, `setParent`, `setDependencies`, `createChild`: read the issue and manage its title, allowed labels, comments, acceptance criteria, GitHub issue type, organization issue-field values (only fields the repository configures), the managed Refinement section, hierarchy and dependencies. The `item.refinementComplete` gate requires the outputs a repository lists under `refinement.require`, ignoring a type or field the owner does not define.
- `breakdown.*`: `setPlan`, `reviewPlan`, `createChildren`: record a validated breakdown plan, approve or reject it, and idempotently create only its approved child entries. The plan and completion gates remain deterministic.
- `agent.*`: `reportProgress`, `reportRationale`, `reportBlocker`, `reportResult`, `reportMilestone`, `recordArtifact`, `askQuestion`.
- `workspace.*`: `get`, `fetch`, `push`: workspace/base/branch metadata and scoped fetch and push.
- `change.*`: `get`, `setMetadata`, `comment`, `resolveFinding`, `listFindings`, `checkCriterion`, `uncheckCriterion` (and `dismissFinding`, which is never grantable).
- `ci.getLogs`: failing or named CI job logs for the current head.
- `conversation.get`: read the concise shared issue handoff without exposing raw harness logs or private reasoning.
- `todo.*`: `get`, `set`, `update`: the item's ordered todo list, written by whichever agents are granted these tools; every forward move closes out what is unfinished; each return to the implementation stage starts a new todo round with an empty list, and an interruption, a retry, a failed exit gate or a restart continues the current round (stable ids; pending, in_progress or done; at most one in progress). Conveyor stores it, not the repository; the todo round's list is kept across runs, the earlier todo rounds stay stored and are shown read-only below it in the Delivery tab, closed by default, and the board shows the current round's progress on the card and its checklist in the item's details. The packaged `todos.js#finished` gate looks at the current round only and its limit (`max`, 9 packaged; `maxOpen` still works) counts all todos of the round; `todo.set` refuses a longer list and says to merge open todos. A todo may carry a `weight` (a positive whole number, its share of the work; one without counts as 1): progress is the weight of finished (done or skipped) todos over the weight of all, rounded down to a whole percent, shown next to the unweighted `finished/total` count on the card and in the Todos section. While an item in the implementation stage (the stage whose exit gate is `workspace.pushed`) has no todo list, the card shows instead the non-manual criteria with a linked test out of all non-manual criteria, labelled "criteria with linked tests". In an implementation run, the answers of `change.recordCriterionTests` and `workspace.push` carry `todoReminder`: a deterministic line naming the current todo and the number still open and reminding the agent to mark finished todos done, or asking for a todo list when there is none; it never changes the list.
- `item.addNote` and `item.listNotes`: short notes agents leave on the item for later runs, in any stage. A note has a kind (`decision`, `dead-end` or `watch-out`), text of 1 to 500 characters and at most 10 paths relative to the repository root; Conveyor records the author, stage, run and time, never the input. An item holds at most 30 notes (a further new note is refused, existing notes are never dropped), and the same kind and text again returns the existing note without an event. `item.addNote` records `item.noteAdded` (note id, kind and stage, never the text or paths). Notes are claims, not evidence: no gate reads them, `item.listNotes` says so, and the handover carries only the number of notes and the tool that reads them (nothing when there are none). Notes stay through returns and new runs and are deleted when the item is purged. The item's Delivery tab shows them in a Notes section.
- `release.*`: `latest`, `listLookups`: published versions, which agents have no network path to. Conveyor asks the upstream itself with its own credentials, so the sandbox's egress does not change and no credential reaches the agent. `latest` returns the newest stable version of a source, or the newest several, optionally with prereleases; for a GitHub repository, the release GitHub marks as latest with its tag, the commit SHA the tag points to, its URL and its publish date; for a package on npm, PyPI, crates.io, pub.dev or Espressif's component registry, the highest version in that registry's own order that was not yanked or retracted, with its page at the registry and, only when the registry gives one, its publish date. For a container image's tag on Docker Hub or `ghcr.io`, it returns the digest of the tag's index (or of its manifest, when it has a single one), the manifest digest of every requested platform, and the image's page; a platform the tag does not publish fails the whole lookup, and any other registry is refused without a request. The registries are read without credentials; an image registry gets the anonymous pull token it hands out itself, which is never stored. Every answer is recorded on the item with an id, the source, the options, the versions and when the upstream answered; `listLookups` returns the item's own records. An answer is reused for one hour after the upstream gave it, for every item and run that asks for the same source with the same options; each reuse is recorded on the asking item as its own lookup, with the original answer time and its own. Answers are kept in memory only, so a restart asks again. A run may make 30 `latest` calls, reused answers and failures included; further calls fail and ask no upstream. A lookup that cannot be answered fails with the reason: nothing is recorded or kept for reuse, and an expired answer is never returned instead.

`agents.<id>.tasks` is the exact grant (default: every grantable tool). The legacy snake_case names remain accepted as aliases, in grants (`tools:` is normalised to `tasks`; using both is an error) and in calls: `source.get_issue` is `item.get`, `source.get_guidance` is `item.guidance`, `source.add_comment` is `item.comment`, `source.set_acceptance_criteria` is `item.setCriteria`, `source.set_system_labels`, `source.set_parent`, `source.set_dependencies` and `source.create_child` map to the matching `item.*` tools, `source.set_pull_request_metadata` is `change.setMetadata`, `workspace.get_context`, `workspace.request_fetch` and `workspace.request_push` are `workspace.get`, `workspace.fetch` and `workspace.push`, `delivery.get_state` is `change.get`, `delivery.get_check_logs` is `ci.getLogs`, `run.report_*` and `run.ask_question` are `agent.report*` and `agent.askQuestion`, and `run.record_artifact` and `workspace.record_artifact` are `agent.recordArtifact`. New configuration and documentation use the camelCase names.

`agent.reportProgress` is the only agent event copied into the shared issue conversation. Agents keep it short and user-facing; raw harness events remain separately retained as technical logs. The next run receives the shared conversation in its initial context and can refresh it through `conversation.get`. The authenticated owner can add messages from the issue detail window. Stage execution remains sequential per issue, so only the active lead agent writes agent messages at a given time.

An owner message is also an explicit resume signal. If the issue is not currently executing, Conveyor answers any open structured question with the message, clears recoverable workflow state labels, restores the current stage, and schedules a fresh attempt. Rejected, blocked, paused, waiting, needs-input, and needs-intervention states are recoverable this way, including post-merge stages when closure is correlated with Conveyor's own merged PR. Dependencies and concurrency remain enforced, so Conveyor reports whether the stage started or is queued. Manually closed, done, inconsistent, and roll-up parent issues are not restarted by conversation.

One dispatcher in the service enforces the grant again after the MCP server's filtering, validates the input schema, the actor and preconditions (an input `headSha` must equal the live change head, so an agent cannot act on a stale view), and journals every mutating call by run, tool and input hash before execution so a retried call returns the stored response. The exception is a lease-protected `workspace.push` before a change exists: the agent uses `workspace.fetch` to fetch both the base and feature branch, reads `refs/remotes/origin/<branch>` in the workspace, rebases onto `origin/<baseBranch>` while retaining every published change, and supplies the fetched feature head as `headSha`; Conveyor reads the remote branch live and gives git that SHA as an explicit force-with-lease. If the branch moved, the agent fetches, rebases, and retries. If a published change is missing from the candidate, it reconciles or reapplies that change before retrying. If the branch is absent, the agent creates it with an ordinary push. Read tools are always live. Legacy verifier agents receive a read/report-only subset even if their definition lists mutation tools. Agent-visible source guidance is supplied by the source plugin so instructions remain exact for GitHub without contaminating the generic engine.

Agents may use harness-native subagents. Only the lead reports to Conveyor or mutates the source. Cost and duration that the harness cannot attribute to subagents are assigned to the lead run; subagents appear with zero separately attributable cost.

## 14. Reliability and recovery

Every run has a durable ID, attempt number, lease, heartbeat, process metadata, log path, and persisted events.

- Stage advancement occurs only after the exit gate opens, its checkpoints and the context are durably recorded, and the source-label transition is confirmed (*legacy*: after exit-verifier success and configured lifecycle actions). Section 8 specifies the journal, idempotency keys, epochs and restart behaviour.
- A process crash or lost heartbeat marks the attempt interrupted and schedules a fresh attempt at the same stage with exponential backoff. Consecutive infrastructure failures use their own configurable limit, default five, then block with diagnostics.
- A sandbox setup failure inside a run is an infrastructure failure: when a Codex command event, a Claude Code Bash tool result or a pi bash tool result shows a failed command that never started (at most ten lines of output, one of them starting with a setup error of the agent CLI's own sandbox: `bwrap: No permissions to create a new namespace`, `bwrap: Can't mount …`, `error building bubblewrap command`), the runner ends the run with an infrastructure error naming it and the agent's result, written without a working shell, is never recorded. The executor retries it with the bounded infrastructure backoff and, once exhausted, stops the item with that reason. An ordinary failing command is unaffected.
- An intentional Conveyor/VPS shutdown interrupts and later resumes the attempt without consuming an infrastructure retry.
- Existing worktree changes are preserved.
- A harness session may be resumed after a question when it advertises `sessionResume`, but correctness never depends on conversational session recovery. The service's copy of a session is the only authoritative one. A container run, here or on a worker, gets a copy of the one session it resumes and can replace no other; what it wrote is stored after the run's code, so a run lost before that leaves the last stored state for the next attempt.
- Usage-limit detection records a waiting state and next retry time, then automatically retries the same configured runner with backoff and jitter. Its retry count is unlimited by default and never falls back to another runner.
- There is no fallback harness in v0.1.
- Source mutations use idempotency records so replay cannot duplicate children, comments, labels, or PRs.
- Merge intent and the managed PR identity are journaled before the merge call so a closing webhook race can always be correlated with the expected post-merge path, and `change.merge` observes an already merged change before acting.
- A pending task keeps its first-pending time, wake-up and deadline across restarts; a persisted wake-up makes the item schedulable again.
- Conveyor keeps a copy of everything it reads from GitHub in its database (`github_mirror`: key, kind, format version, data, time, and for reads whose key names no item, such as a commit's check runs or a job log, the pull requests that read them). Entries owned only by finished work (item closed on GitHub, no open pull request, no open question; owner taken from the key or from that record) are deleted once last written longer ago than `settings.retention.githubMirror` (default 30 days) by the retention pass; listings, GraphQL reads, permissions, unattributable and older rows are kept, and a later read fetches from GitHub as for any miss. Every read is answered from the copy; only an item it does not hold, of another format version, or older than its kind's lifetime (`settings.githubCache`) is read from GitHub. Deliveries replace held issues and pull requests (never with an older state), patch matching issue entries in held listings, and update check runs; review, relationship and `member` deliveries drop what they changed. Conveyor's own full issue writes replace the matching entries in held listings, while label writes patch only the listing labels; a pending listing read preserves labels patched while it was in flight. Other own writes store what GitHub returns or drop what they changed. A git push Conveyor makes drops the cached reads of the branch's pull request (the pull request, its reviews and comments, check runs), and a head fence or lease push that sees a head differing from the cached one drops them and reads once more before refusing, so a lost webhook cannot hold an item. Nothing reads a managed repository periodically, with one exception: each `settings.reconcileInterval` Conveyor reads afresh, one by one, the items that advanced and still wait for GitHub to show their new stage label, because the delivery of that label can be handled before the advance is stored or be lost. The labels read decide: an item that shows its new stage starts it, and one that is paused, or does not show it, keeps waiting. Mergeability is not waited for: `change.mergeable` passes unless GitHub reports a conflict, the merge decides, and a refusal while GitHub is still computing is retried. An issue or comment delivery's sender answers the trust questions for its change; provenance is read only when it cannot. At start Conveyor reads only the issues changed since the newest change it stored, asks GitHub to redeliver failed deliveries of the last day once it listens, and pings the webhook. Webhook health comes from deliveries: a repository quiet for an hour is pinged, and only an undelivered ping marks it unhealthy, which alerts operators and changes no behaviour. A polling repository is read in full every `settings.reconcileInterval`, its issue listing and the event history of each changed issue from GitHub rather than from the copy, so a label added on GitHub is enrolled at the next read; an enrollment that stays blocked (untrusted labeler, no verifiable actor, permission or history not readable) and a failed issue listing are logged with the repository and issue. A superuser's `repository.sync` command (**Sync now** on the repository page) reads one repository afresh at once, re-checking every enrolled item's provenance and author permissions and re-reading relationships, for changes GitHub sends no event for, such as a collaborator's permission.
- Every state change is recorded, in its own transaction, as an event in an append-only log; subscribers react only after the transaction committed, so a rolled-back change has no effect elsewhere.
- Interruption sends a graceful termination signal, waits a configurable short deadline, then force-kills the process tree while preserving logs and workspace files.
- Graceful service shutdown stops admitting work, interrupts child processes, persists state, and releases leases.

## 15. GitHub synchronization

The GitHub adapter listens for issue, label, comment, subissue, dependency, pull-request, check/workflow, and deletion/transfer events relevant to configured repositories.

Deletion or transfer out of a configured repository interrupts local execution immediately, removes the item from active projections, and preserves its audit history. It performs no follow-up source mutation.

Reconciliation compares GitHub with the SQLite projection. Source facts win. Conveyor-owned queue rank, attempts, logs, and cost remain local facts.

When source state and labels disagree, the UI shows both and an explicit warning. Examples include:

- Closed issue carrying an active pre-merge stage label.
- Ordinary done issue still open and therefore closable.
- Multiple configured stage labels.
- Missing parent, dependency, branch, or PR.
- PR merged outside the expected pipeline.

Conveyor does not silently repair an ambiguity that could restart or skip work. Safe creation of missing configured labels and refresh of Conveyor's own status comment are allowed while the issue is active.

A verified delivery is stored and recorded with what it means for Conveyor (an issue, relationship, pull request or CI fact, never its text) in one transaction. Issue and relationship deliveries reconcile only the issues they name; CI and pull request deliveries update the CI indicator and the status comments of the items involved, read the runs only when a run or suite finished, and wake the tasks waiting for that commit or pull request. A delivery that names nothing Conveyor tracks reads nothing.

### Events and commands

Every action a person or the CLI takes is a command (`src/commands`): validated, authorized on the server, run inside a correlation scope and recorded as `command.accepted` or `command.rejected`. Every change of state is an event in the log (`events` table, [events.md](docs/events.md)), recorded by the method that makes the change in the same transaction, with the actor and the correlation id of the command, delivery or tick that caused it. Reactions (waking a parked item, scheduling, the dashboard, event sinks) subscribe to events and never run inside the change. Every event has a class: `fact` (a change of Conveyor's own state, recorded in the transaction of the change), `ingest` (what a plugin observed at a provider, such as a verified webhook delivery, with the plugin as its `source`), or `trace` (what the service is doing: a timer firing, a scheduling decision; recorded outside any change, never relied on by the core, and kept for a day). An event recorded by work that reacts to another event (a bus subscriber, and the work it starts) names that event as its cause (`causationSeq`), so a chain of reactions can be followed back (`conveyor events --caused-by <seq>`). Event payloads carry identifiers and states, never secrets; only an event type the catalogue marks as content-bearing may carry user-written text. Sinks receive the classes they select (facts and observations by default) at least once, in order, from a durable cursor, and content-bearing events only when they ask for them. The log is kept for `settings.events.retention`.

## 16. Web UI

The UI is an operations console, not a general Kanban editor. It is a client-rendered Preact application fed by a live model the server keeps; the server renders no dashboard page. Only the sign-in form is a server page.

### Live dashboard model

The server keeps one normalized model of what the dashboard shows: `items` (each item's card, its board `placement` and `order`, and whether it needs its owner), `stages`, `questions`, `repositories`, `restrictedRepositories` (superuser only), and `system` (usage, draining, runner capacity, active runs, warnings). It holds every current item and the 50 most recent finished items; `system.doneTotal` counts all of them.

- `GET /api/v1/snapshot` (signed-in session) returns `{ seq, model, status, account, csrfToken }`. `seq` is the last patch the model includes. A regular user receives no superuser-only entities.
- `GET /api/v1/stream` (signed-in session, server-sent events, `Last-Event-ID` or `?after=<seq>`) first replays the patches after that sequence, or sends `reset` when they are no longer all kept (the client then loads a new snapshot). It then sends one `patch` message per change, `{ seq, entity, id, op: "upsert" | "remove", data }`, where an upsert of a known entity carries only its changed top-level fields (a field that became empty is `null`). `status` messages carry the server status when it changes; `keep-alive` arrives at least every four seconds.
- Changes to state invalidate the model. It is rebuilt once a burst of changes settles (250 ms, at most 1 s), diffed against the previous build, and the patches are sent to every open stream. The work per change does not depend on the number of open dashboards, and nothing is built while none is open. A rebuild that changes nothing sends nothing.
- Patches are a projection for signed-in dashboards: they may carry the titles and other text the dashboard shows, they are never stored, and they never reach event sinks. Recorded events keep their rule of identifiers and states only.
- Each item also carries `conversation`, the id of its newest conversation message, so an open conversation reloads when it grows.
- With a `workers` endpoint configured, an item that has a step running also carries `machine`, and each entry of `system.activeWork.runs` carries the same `machine`: the name of the worker whose active lease holds the item's current step, or `coordinator` for a running step without an active lease (a revoked worker keeps its name while its lease lasts). It is read from the live leases and running runs only, never from history. Without a `workers` endpoint no `machine` exists. An item's `waiting` of a wait for a worker also carries `missing`, the reason after "Waiting for a worker: ", and stays while its next look is due.
- `GET /api/v1/done?limit=<1-500>` (signed-in session) returns the `limit` most recent finished items, for Done beyond the live model's own. With the Board's `q` and `repo` filters it returns the most recent finished items that match them, searched among all finished items.
- `GET /api/v1/items/<repository>/<number>` (signed-in session) returns one item's card, with the session's CSRF token, for an item the live model does not hold (finished long ago); unknown items are 404.
- `GET /api/v1/views/<setup|team|reports|operator|accounts|notifications|about>` (signed-in session) returns a view's own data: the whole configuration with the team for Setup (read-only: the pipelines' stages, steps, agents and failure routes, each stage's enter and exit gates in evaluation order (a function gate with its reference, `with` values, failure route and the code of the gate file the next evaluation loads, read from `<home>/scripts/` before the packaged gates and shown as plain text, or the reason there is none; a built-in check with its task description and settings; a repository's overriding values beside the pipeline's; and the files to edit, relative to the home), each repository's configuration, the runners and workers, and the rules; never a secret, an environment value or a machine path; Team and Repositories are panels of Setup, so `/team` and `/repositories` open it and `/team/<agent>` opens a profile over it), the team, a report (`period` or `from`/`to`, and `repository`, repeated for several; a repository that is not configured gives 404; with none it covers every repository: headline totals, the trend per day, week or month by the period's length (moves forward, deliveries, returns, stops, items stopped and questions open at each step's end, tokens, time parked on `ci.*` tasks and other parked time, agent time, lead time), tokens per harness type of the agent each run's execution event names, the average time per stage from arriving until moving on with the agents' run time and the returns its gate sent, the items by number of returns with the ten returned most, and per repository the items in progress, stopped and waiting for input now), the Operator for a run (`run`) or the latest (what the Operator chat shows; the Operator has no view of its own: a floating chat button on every view opens it, and `/operator` and `/operator/runs/<run>` open the board with the chat open), the accounts (superuser only), the reader's notification settings, the running build. `POST /steering` answers `{ ok, runId }` instead of redirecting when the request accepts JSON.
- `GET /api/v1/recent` (signed-in session) returns one Activity page as JSON for the same `type`, `repo`, `beforeAt` and `beforeId` parameters as `/activity`. The Activity page lists completed stage transitions, completions, and chosen event-log events (questions, decisions, changes, agent runs and system changes) as sentences built from their identifiers and states, with who caused them; agent runs and roll-ups are shown only when chosen. `/recent` redirects permanently to `/activity` with its query.
- Every dashboard address (`/`, `/board`, each view's path, `/repositories/<id>`, `/team/<agent>`, `/reports/<repository>`, `/operator`, `/operator/runs/<run>`, `/status` and `/issues/<repository>/<number>`, optionally followed by `/conversation`, `/journey` or `/logs`) serves one static page, the same for every reader, with a loading skeleton and the application script (`/assets/app.js?v=<version>`, cached for good per version). `/accounts` is refused to a non-superuser. A signed-out reader is sent to sign in and back to the address. The legacy query addresses (`/?view=…`, `/?issue=…&tab=…`) and `/agents/<id>` redirect permanently to their path form, and `/app/…` redirects to the same address without the prefix.
- `/profile`, `/accounts`, `/settings/notifications` and `/about` open the Settings dialog on its Profile, Users or Notifications tab, or the About dialog, over the board, and the address becomes `/board`. Settings and About are dialogs, not views: they have no address of their own.
- The application renders every dashboard view in the browser from the snapshot, the patches and each view's own data, and reads the view, its filters and the open item from the address. An item opens over the view it was opened from. A redraw keeps the reader's place: when cards appear or move above the card nearest the middle of the screen, the page scrolls by the distance that card moved.
- A page checks its stream when it returns to the foreground, receives focus or comes back online, and every five seconds while open; a stream silent for twelve seconds or closed by the browser is reopened from the last applied patch. A failed reload of the snapshot is retried after 1, 2, 4 … seconds, at most 30. A page whose session ended goes to the sign-in form.

Primary views:

- A single horizontally scrolling Kanban row ordered as the built-in Backlog lane, exactly one column for every configured stage including the first stage, and the built-in Done lane.
- Backlog contains ordered, top-level, open issues carrying the base enrollment label that have not started and do not yet carry a stage label. Once execution starts, the card moves to its configured stage.
- Done contains every source-closed issue that retains any Conveyor label. It initially shows 20 cards; a load-more control shows older ones.
- GitHub's close reason is projected independently: `completed` renders as Completed; non-completion or absent close reasons render as Closed. Both remain in Done and require no attention.
- An open enrolled issue with a missing, unknown, or conflicting stage label that is not a valid untouched backlog item is listed in **Needs you** as blocked, with the label problem as its reason, under the same ownership rule as a stopped item. Such issues never disappear from the UI and are not guessed into a stage. The former needs-attention view is gone: `/attention` and `/?view=attention` redirect to `/board`.
- An item that has been in `awaiting-source` (Conveyor moved it to a stage and its source has not shown that stage yet) for more than 15 minutes, three default `reconcileInterval`s, needs attention: a wait that long holds a slot while the item looks active. **Needs you** lists it, under the same ownership rule as a stopped item, with the stage it waits for and the time it entered `awaiting-source`; a repeated write of the same stage state does not move that time. An open dashboard shows it within one status read, without an event. The `GET /v1/status` payload of the control socket, which `conveyor status` and the operator MCP `conveyor_status` tool return, lists such items as `awaitingSource: [{ item, title, stage, since }]` (empty when there are none), and `conveyor status` prints them in an `Awaiting source` section. They are not stopped: their projected state stays as it is and `stopped` does not name them for this. Paused, finished and closed items are never listed.
- Hierarchical parent/child roll-ups.
- The Graph view was removed: the Board's family rows, dependency lines and trace show the same relationships. `/graph` redirects permanently to `/board`.
- Waiting for input.
- Blocked, rejected, needs-intervention, done, closable, paused, and source-closed status presentation on cards.
- Run, stage, repository, issue, agent, and total cost summaries.
- The shared header: a dot for the page's connection to the server it was loaded from (green while the stream is open; red and turning while it reconnects; it opens nothing), the runners, one usage ring per agent harness with a usage window whose reset is still ahead (the ring shows the lowest remaining share; its details list each current window with what is left, its reset and its report time; a window whose reset passed is not shown), Needs you (the count of things waiting for a person, opening their cards; it replaces the Board's Needs you panel) and the account menu (the signed-in account, then Settings, About Conveyor, Sign out).
- Settings: tabs Notifications (browser push), Theme, Users (superuser only) and Profile. About: the running version, build time and commit, runtime, source and release-notes links, licence.
- Status: the coordinator and each worker (load, storage, releases, container engine, agent harness versions, jobs out of slots, problems, the runs each holds), and each agent harness's current usage windows and versions. A worker's address is not shown: workers do not report it.
- A persistent draining notice on every authenticated view while service admission is paused. It names the recorded reason and makes clear that work already running continues. A pending upgrade additionally names its target version and links to that release's GitHub tag; operator, restart, rollback, and other drains do not infer a release from their reason text.

Every card links directly to its source issue. Its detail header shows the repository and issue number and one source-issue link that opens safely in a new tab from every detail tab. The Item tab shows the item's stage badge, using the configured stage icon when one exists; the badge reads Backlog or Done for those board positions. Issue detail shows:

- Current source state and labels, projected stage, and inconsistencies.
- Parent, children, dependencies, and global/sibling order.
- Acceptance criteria, each with one state (Waiting, Tests linked, Approved or Manual) and its linked test evidence; an item with no criteria says "No acceptance criteria recorded.". There is no filter.
- Why the current action is running and what the agent is doing.
- Lead agent, runner, model, effort, duration, attempt, and feedback cycle.
- Sanitized command/tool activity and concise rationale summaries, never private chain-of-thought.
- Logs, artifacts, branch, PR, checks, deployment, and merge state.
- Questions and answer controls.
- Blocker reason and exact required action.
- Event timeline and cost breakdown.
- The item dialog has the tabs Item (the description without Conveyor's managed sections, from `GET /api/issues/<id>/description`; the stage with promote and pause; labels; relationships; an open question; a stop with its why, what it holds up, who acts and the options to continue), Delivery (acceptance criteria, test plan, constraints, todos, manual gates, indicators, then the item facts and the time and usage by stage), Conversation, Journey and Technical logs. The usage by stage comes from the item's journey (`GET /api/issues/<id>/journey`, field `usage`: per stage the runs, run seconds, input, output and cached tokens, the amount, null only when no run has a price, `unpricedRuns` (runs without a price, so a partly priced amount is the known part) and `outputIncomplete`, true when any run's output count is not exact).
- A repository opens in a dialog over the current view (`/repositories/<id>`): it shows the same facts and controls the former repository page did. Loaded on its own, the address shows the dialog over Setup.
- An item's Technical logs list its agent runs and its `script.run` steps together, the newest first. The list loads without events (`GET /api/issues/<id>/activity?runs=only`, 20 runs to a page); a run's events load when it is opened. Each execution is recorded (store table `step_executions`) with the machine it ran on (the coordinator, or a worker held by its id and the name it had then), its start and end, and how it ended: `done`, `failed`, `interrupted` or `lost` (the worker was lost with the job). A step still running at a restart is closed as `interrupted`. The activity view model shows `machine` (`{ kind: "coordinator" }`, `{ kind: "worker", name }` or `null`) only when the configuration has a `workers` endpoint; runs stored before the record existed have none. The Journey no longer lists steps on workers.
- The dashboard's Status page lists each worker that was not revoked with its presence (a draining worker is connected) and its active leases, whether or not their origin is known, out of its slots (`slotsOf`; a worker without facts has none). Each worker links to its page `/workers/<name>` (name `[a-z0-9-]{1,63}`, of the worker that was not revoked). The page lists, by worker id and never by name, the steps recorded on it (`step_executions`), the newest first, 20 to a page; `nextBefore` is the id the next older page follows, and a cursor that is not one of the worker's steps gives an empty page. Each entry carries the item (repository and number), stage, step, start, duration and the recorded `outcome` (`done`, `failed`, `interrupted`, `lost`, or null while it runs). The data is `GET /api/v1/workers/<name>?before=<step id>` (session required: 401 JSON without one) and, on the control API, `GET /v1/workers/<name>?before=<step id>`, both answering `{ worker, steps, nextBefore }`; the control response never carries the worker's public key. The Status page lists the coordinator first, then each worker, with CPU load (`loadavg` of one minute over the available threads, shown as a percentage), memory and disk in use, and for a worker the age of its newest load report (`worker_load`); a worker without a report says it has not reported, never zeros, and an unmeasured figure reads unknown or unavailable. The dashboard's worker page (`GET /api/v1/workers/<name>`) also carries `history.day` (last 24 hours, averaged by the hour) and `history.week` (last 7 days, averaged by the day), oldest first, and `now`, the time its ages and windows count from; the control response does not.
- A live shared conversation containing owner messages, concise agent progress, and Conveyor script/action start and result messages; raw run events remain under Technical logs.

Each configured stage heading names its responsible agent and title. Deterministic script and source-action stages are identified as `Script`.

Text that Conveyor composes for people follows the packaged writing rules. A conversation message, the status comment and the pull request description name a stage by the name the board shows (its configured `name`, else its id in words with acronyms such as CI in capitals), never by its id, and contain no emoji. A stage completion message starts with the stage's name ("Refinement completed. Next: Planning."). When an agent cannot run and another takes over, the conversation gets one sentence naming the agent, the cause in plain words (its login expired or was refused, a usage limit, its process exited with an error, or its command could not be started) and the agent that takes over; the harness's own output goes only to Conveyor's log for the item. A stopped agent's reason and summary keep their line breaks; a long reason is shortened only after a complete sentence. A failed exit gate is reported in words: the stage's name, what is still open (a review finding by its file and line and its author, with a link; a review thread by its author, with a link) and where the item goes next; no task, step or finding id appears, while the next agent still receives the full message and the finding ids through the gate's recorded details. The status comment opens with the stage, the state and, for a stopped item, its reason, and holds the acceptance criteria with their evidence in a `<details>` block that is closed by default. The pull request description Conveyor manages opens with the agent-written description, and the criteria checklist follows in a `<details>` block that is closed by default; the checklist's markers are unchanged, so pull requests opened with the earlier layout are read the same and are wrapped when next written. Every packaged agent prompt carries the same writing rules, defined once in `examples/config/instructions/writing-rules.md`.

Live updates are the patch stream of the live dashboard model (above); a page reconnecting with `Last-Event-ID` receives the patches it missed, or is told to reload when they are no longer kept. The stream emits an EventSource-observable keep-alive every four seconds, so an idle connection is not treated as stale. One Conveyor status comment per issue, identified by a hidden stable marker, is updated on meaningful transitions and debounced progress intervals to reflect stage, attempts, blocker, PR/deployment, and cost without exhausting source rate limits. If deleted, it is recreated on the next active synchronization. Separate comments are reserved for questions, rejection, and final outcome to avoid conversation spam.

Authentication is one configured username/password. Password verification uses a strong stored hash; login attempts are rate-limited; sessions use signed, HTTP-only, secure, same-site cookies with CSRF protection. The GitHub webhook endpoint is outside the login middleware and requires GitHub HMAC verification. Cloudflare Tunnel may expose the single HTTP service.

## 17. Cost and usage reporting

The engine always measures wall-clock duration. Runners normalize any available usage into:

```json
{
  "durationMs": 12345,
  "usage": {
    "inputTokens": 0,
    "outputTokens": 0,
    "cachedTokens": 0
  },
  "cost": {
    "amount": 0,
    "currency": "USD",
    "source": "reported"
  }
}
```

Cost source is one of `reported`, `calculated`, or `unavailable`. When a runner exposes tokens but not money, optional configured price tables calculate an estimate. Without either, amount is zero with source `unavailable`; the UI must not imply that the run was truly free.

Reports aggregate by run, attempt, stage, issue, repository, lead agent, runner, model, day, and all-time total. Subscription-backed executions may intentionally configure monetary cost as zero while retaining usage and duration.

## 18. Minimum database model

The initial schema contains:

- `config_snapshots`, `repositories`, and `source_cursors`
- `source_events` and `source_mutations` with delivery/idempotency keys
- `issues`, `issue_relationships`, and `dependencies`
- `enrollments`, `workspaces`, and `pull_requests`
- `queue_ranks`
- `stage_states`, `stage_attempts`, `stage_transitions`, and `feedback_cycles`
- `runs`, `run_leases`, and `run_events`
- `questions` and `answers`
- `item_contexts`, `context_history`, `task_executions` and `stage_cursors` (task-chain execution state; `item_contexts` also holds the stage epoch)
- `ci_marks` and `advisory_ci_watches`
- `criterion_approvals`, `criterion_test_evidence`, `criterion_test_evidence_tests`, `findings` and `finding_events`
- `conversation_messages`
- `artifacts` and `log_files`
- `usage_cost_entries`
- `web_sessions`
- `workers`, `worker_enrollments` and `worker_leases` (other machines: public keys, token hashes, and the lease of each job with the step it ran)

All workflow-changing writes are transactions. Migrations are numbered, automatic on startup, and backed up before applying a destructive migration. SQLite foreign keys and busy timeouts are enabled. A configurable online SQLite backup runs daily by default and retains seven copies.

Raw logs rotate and compress at a configurable size. V0.1 does not delete audit summaries, cost records, or raw logs unless an explicit retention policy is configured; the UI warns when configured data storage crosses its warning threshold.

## 19. Security assumptions

This is a trusted single-user VPS tool, not a hostile multi-tenant execution service.

- Codex receives automatic approvals and workspace-write access scoped to the issue worktree plus the minimal Git worktree administrative paths required for local commits and shared-object reads; the primary checkout's files remain outside its readable and writable scope.
- Reviewers receive read-only workspace access.
- Process environment is allowlisted per harness; web/session and source API credentials are never passed to agents or ordinary scripts. A deployment script receives only secrets explicitly allowlisted for that script.
- An agent run's environment is exactly what the configuration lists: the `settings.environment` of the root (default `USER`, `LOGNAME`, `PATH`, `TERM`, `COLORTERM`, `LANG`, `LC_ALL`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` from the service), the repository, the native stage, the harness entry and the agent, in that order, the last definition of a name winning, an empty value taking the service's value when the run starts, except `PATH` in an imaged run (here or on a worker), which gets the image's own `PATH` unless a level sets one to a value. Nothing else is inherited from the service and no name is filtered. A variable whose winning definition is the harness entry's reaches the harness program only: Codex excludes it through `shell_environment_policy.exclude`, Claude Code's `CLAUDE_CODE_SHELL_PREFIX` (written for every run, with or without `agentEgress`) and pi's `shellCommandPrefix` unset it before each command. Conveyor sets `HOME` (a per-run home holding only a `.gitconfig` with the repository's `user.name` and `user.email`), `SHELL`, `TMPDIR`, the run's `CONVEYOR_RUN_ID`, `CONVEYOR_REPOSITORY_ID`, `CONVEYOR_ITEM_ID`, `CONVEYOR_STAGE_ID` and `CONVEYOR_AGENT_ID`, and each harness its private login directory (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR`); configuring one of these at any level is a configuration error. The service's `CODEX_HOME` is never mounted: the harness gets a private `CODEX_HOME` inside the run's home holding a copy of the authentication record (and, for a resumed run, that session's record), the shell policy removes `CODEX_HOME` from the environment of commands the agent runs, and the copy is deleted with the home when the run ends. Only regular files are synchronised back (symlinks are never followed, and only a well-formed JSON `auth.json` plus session records replace the service's). Residual risk: the copy lives in the run home, which the harness's commands share in the same namespace, so the policy only hides its location, not the file; masking it from commands needs nested Codex sandbox selection (#511).
- Codex confinement layer by launch mode: Conveyor's wrapper is always Codex's only sandbox, with or without repository `agentEgress`. Every Codex launch (fresh, resumed, steering, or a legacy verifier check, in any access mode) starts Codex with its own sandbox disabled (`danger-full-access`) so it never attempts a nested user namespace, which hosts that allow unprivileged user namespaces only at the top level refuse. The configured access mode is enforced by the wrapper's mounts: `read-only` mounts the worktree and Git metadata read-only; `workspace-write` makes the worktree, Git metadata and configured writable roots writable; every confined run has a private, writable `/tmp`. With `agentEgress` the wrapper also confines the network. Without it, network access for Codex and its commands is unrestricted, as for Claude Code (commands of a `workspace-write` run no longer get the network block of Codex's own sandbox); `agentEgress` remains the way to restrict the network. A `danger-full-access` agent without `agentEgress` is confined by nothing beyond a private `/tmp`.
- Claude Code agents (read-only and workspace-write, fresh and resumed sessions) run in the same empty-root namespace as Codex: the worktree, the run's private home and scratch, artifacts, the narrow linked-Git paths, runtime files (the resolved Claude Code executable alone: Claude Code names no release manifest, so no release root is mounted beside it) and the configured writable roots are mounted; the service home, Conveyor configuration and data directories, other worktrees, other repositories' checkouts and the service user's credential directories are not. Every confined agent also has a private, writable `/tmp` (a tmpfs, also under `read-only`; it is scratch space, not worktree access), so tools that hard-code `/tmp` work and neither the host `/tmp` nor another run is visible. Only the Claude configuration directory (`CLAUDE_CONFIG_DIR`) is mounted writable so the harness can authenticate. Residual risk: commands the harness runs share that namespace, so its credential file is readable by them until nested command sandboxing lands (#511). Claude Code never runs with `danger-full-access`, and a run fails before starting if confinement cannot be established.
- pi agents (read-only and workspace-write, fresh and resumed sessions) run in the same container mount plan, which is pi's only sandbox. The runtime files are pi's npm package root (for pi's official installer, the current release directory `~/.pi/agent/install/releases/<current-version>`, which holds the package and its dependencies; the launcher and the rest of `~/.pi/agent` are never mounted) and the interpreter its CLI script's `#!` line names (for the official installer, the installer's Node under `$XDG_DATA_HOME/pi-node/current/bin` when present; both resolved, both read-only), beside the run-scoped MCP server's and the agent's MCP servers' commands. The service's pi agent directory (the runner's `configDir`, default `~/.pi/agent`) is never mounted: `PI_CODING_AGENT_DIR` names a private one inside the run's home with a copy of `auth.json` and `models.json` (a relayed login excepted, see below) and Conveyor's own `settings.json` and `mcp.json`; the operator's settings, trust decisions, extensions and MCP servers are not used. pi starts with `--no-approve`, so a repository's `.pi/` configuration (settings, MCP servers, extensions, skills, prompts) is never loaded; context files such as `AGENTS.md` are. Its tools follow the agent's access: `read`, `grep`, `find`, `ls`, `bash` (not with `shell: false`), plus `edit` and `write` under `workspace-write`, and only the Conveyor server's and the agent's servers' MCP tools (an agent server's `enabledTools` are the only ones not hidden). pi's API-key logins for the built-in `openai` and `anthropic` providers and its `openai-codex` subscription login are relayed in a container run (a pi agent with an effective image), with or without `agentEgress`: the run is in the holder's network with the host credential relay (empty `httpsHosts` without `agentEgress`; the relay never widens an allowlist), its private `auth.json` holds only the run's placeholder for that provider, and its private `models.json` only the provider's `baseUrl` pointing at the relay plus the model definitions the service configured for it (never another provider, a key or a header). The key is the provider's stored `api_key` entry in the service's `auth.json`, which pi uses before the environment, else the provider's key variable from `settings.environment` or `credentialVariables`; none of the provider's key variables, the service's other logins or the secrets of its `models.json` enter the run, and a routed run's `auth.json` is never synchronised back. For the subscription (selected by the runner's `provider`, or by an `openai-codex/<model>` model when it names none) the run's private `auth.json` holds a placeholder OAuth record pi accepts without refreshing (the placeholder is shaped like the token pi decodes for its account header and carries only the non-secret account id; pi uses its HTTP transport; model definitions keep no endpoint of their own; the service's `OPENAI_API_KEY` is withheld), the relay sends the stored access token to the ChatGPT backend, and the service refreshes a token whose stored expiry has passed against `auth.openai.com` once per `auth.json` for all concurrent runs, replacing only the `openai-codex` entry atomically (mode `0600`, under pi's own `auth.json.lock` and a re-read, so host edits are kept); a failed or unusable refresh, or a login of another account than the run started with, fails that request with 502 before anything is forwarded. A run that does not use the subscription never gets it in its private copy, and a run is refused when any of its mounts (the effective filesystem plan) would show the file the relayed login is stored in. Anything the relay cannot serve (another provider, another provider's OAuth login, a `!command` key) fails the setup of the run, naming its provider. When the run ends its session records (into `conveyor-sessions/` of the service's agent directory) and, for an unrouted run, the records the run itself changed in a well-formed `auth.json` (merged into the service's current file under its lock, never the subscription) are synchronised back, from regular files in real directories only; the private home is then removed. The variables of the harness entry's `settings.environment` (and the deprecated `credentialVariables`) are passed to the pi process only (a relayed provider key holds the run's placeholder); pi's `shellCommandPrefix` unsets them and `PI_CODING_AGENT_DIR` before every command. Residual risk, as for Claude Code: commands share the namespace, so the copied login and the pi process's environment (`/proc/<pi pid>/environ`) stay readable by them until nested command sandboxing lands (#511). Without `agentEgress` the network is unrestricted for pi and its commands in an unrelayed run, so a `workspace-write` pi agent needs `network: true`; a run with a relayed login has the relay and nothing else. pi never runs with `danger-full-access`, and a run fails before starting if confinement cannot be established or the command is neither pi's npm package nor the official installer's launcher of a valid, present release.
- The configured Operator is an exception to the normal steering workspace: owner-started and scheduled Operator runs start in an empty scratch filesystem. The namespace exposes only scratch, the resolved Codex and scoped MCP runtime directories, the run-scoped MCP context, resolver and CA files. `HOME` remains scratch; no host home directory, steering workspace, Conveyor configuration, database, or Codex credential is mounted. Its only Conveyor state comes through its run-scoped MCP grant. A failed confinement setup prevents the agent from starting rather than falling back to a host-readable sandbox.
- **The Operator on Claude Code.** Every Operator run (the stop-explanation run, recovery, the scheduled check and an owner's request) runs on Codex or on Claude Code: Claude Code's `steer` is a read-only or `workspace-write` turn in the same namespace and relay as its stage runs, whose final message is the report. An Operator run in the namespace gets the route to Conveyor's MCP endpoint (the Unix socket through the sandbox bridge, and no other host loopback service) whatever `agentEgress.allowLoopbackMcp` says: that setting governs repository stage agents; an Operator run belongs to no repository. The run holds only the relay's placeholder, never the login. A harness without `steer` (Pi) cannot run the Operator: `conveyor doctor` fails its `Operator` check naming the runner type, with a fix, the dashboard's Operator panel says the Operator cannot work and why and disables "Send to operator", and a request is refused. The panel also shows the reason when the latest Operator run of any kind failed.
- **Stop explanation.** An item's current stop may carry a structured Operator explanation: advice for the person reading the stopped item. A stop is one completed `stopped` stage transition of the item; a later stop of the same item has a different id. The tool `operator.recordStopExplanation` takes `{ itemId, stopId, whatHappened, cause, certainty, finishedWork, whoActs, options }` and works only in an Operator run started for exactly that item and stop. `certainty` is `certain`, `likely` or `unknown`. `finishedWork` is `safe` or `at-risk`; Conveyor words it and the Operator gives no holds-up text, so only recorded dependencies say that other work waits. There are two to four options, exactly one recommended with a reason, each with a cost or risk and a kind: `retry-now`, `retry-later` (`delayMinutes` 1 to 1440), `return` (a stage earlier than the stopped one), `pause`, or one of four steps Conveyor verifies and carries out itself: `rerun-deploy`, `start-check` (with `checkName`), `update-branch` or `re-review`. Conveyor writes each option's action text from its kind and parameters; an `effect` field is refused. Finding ids, `AC-n` criterion numbers, commit hashes and task names the text cites must exist, or the call is refused; a stop that repeats the previous one (retried before, same stage, same change head) may not recommend a plain retry. It is kept per stop. `explainStop` returns it only while that stop is still the item's latest completed transition and the item is blocked, in error, in needs-intervention or rejected; after the item resumes, and again after it stops anew, nothing is returned until a new one is recorded. When none was recorded, Conveyor builds the explanation itself from the facts journaled with the stop (see **Conveyor's own explanation**); only a stop that has no recorded facts shows its fixed fallback: its own sentence for the state, "The cause is not known", "Retry now" and "Pause". What the stop holds up is read from the open dependents of the item when shown. Recording appends `item.stopExplanationRecorded` carrying the stop id only, never the text. It is advice only: it never changes the item's stage, state, labels or recorded stop reason, and no gate or routing decision reads it.
- **Conveyor's own explanation.** The explanation never depends on the Operator. Every stop is journaled with its facts (`stopFacts` in the stop transition's detail, so they survive a restart): the return limit (the number `settings.maxReturns` and the last failure that sent the item back), required CI that failed again after its one automatic rerun (each check named), known flaky tests whose reruns are spent (each test named as a known flaky test), a script step whose container recorded a memory kill (with the job's limit and the recorded peak, and who-acts telling the owner to raise `settings.resources.memory` before retrying), repeated infrastructure failures (the number of attempts and the last error), a stay of GitHub or of a stage script's temporary failure beyond `github.outageWaitLimit` (since when), any other task failure, exhausted retry or `stop` route (the failure message), and an agent's own explanation. From them Conveyor words what happened, why (certainty `certain`) and the options: after the return limit and after an out-of-memory stop a plain retry is never recommended, after the first CI stop the recommended option is the retry that hands the failure to the stage the CI handoff names (a repeated stop recommends a pause), and after an outage the recommended option is to retry later. The Operator's recorded explanation for the current stop, when there is one, replaces all of this and is never merged with it. When the Operator's run for the current stop failed or timed out (an `operator.stopSummaryFailed` run event for that stop id), the explanation keeps Conveyor's cause and says that the Operator could not write its own; nothing says so while a run is still going, for an earlier stop's failure, or when no steering agent is configured. "The cause is not known" appears only for a stop with no facts, such as one recorded before this existed.
- **An agent's stop explanation.** A run result with outcome `failure` may carry `stopExplanation`: `cause` (plain words) and two to four `options` (`label`, `description`, `recommended`, `recommendedReason`), exactly one recommended with a reason; `null` or absent means none. A result that breaks these rules is refused as an invalid result and the same-session correction sends the agent the validation message. When the agent's result stops the item, its cause is the why and its options, in its order, are the choices; choosing one runs the stopped stage again and the run's conversation carries the option's label and description and the owner's note. Without a `stopExplanation` the agent's reason is the why.
- **Stop explanation on the dashboard, in the status comment, the terminal and the push.** The item view's Blocking reason section shows the explanation's five parts and its options, the recommended one marked with its reason, each with the action text Conveyor wrote and its cost; without a recorded explanation it shows the fallback. A **Needs you** card shows the what-happened sentence and opens the item. A **View full result** control opens the complete recorded reason and its evidence unchanged, as text, in a separate dialog over the item. The status comment of the source issue shows the same parts and options, followed by the whole technical reason in a collapsed section. `conveyor item show` prints the parts, the whole reason and, for each option, `conveyor item choose <item> <option>`, and `conveyor item answer <item> <text>`; `conveyor status` shows the whole what-happened sentence; `item show --json` carries `explanation` (null for an item that is not stopped). A push for a stop shows the item's title and the what-happened sentence (or the fallback sentence); it is held back while an Operator run for that item is still running, so it carries the explanation. Agents and gates keep receiving the full recorded reason.
- **Choosing an option.** A superuser chooses an option on the dashboard, with `conveyor item choose` (commands `item.choose` and `item.answer`), or answers in their own words. A choice goes through the paths of `item retry` and `item pause` (a `return` option retries to the earlier stage), and the agent receives the option's text and the note, attributed to who chose, as a conversation message. Option ids belong to the stop, so a choice for a stop the item has left is refused as "moved on" and changes nothing. A `retry-later` choice is stored in SQLite (`item_scheduled_retries`, one per item) with its stop and time, survives a restart, and is dropped without effect when the item was retried, paused or moved on first; while it waits, who has to act reads "Nobody needs to act".
- **Stop-explanation run.** Every completed stop starts exactly one Operator run, provided a steering agent (`web.steering.agent`) is configured; without one nothing starts and the stop is recorded as before. The run is read-only: its grant is exactly `operator.getBoard`, `operator.findItem`, `operator.getItemHistory` and `operator.recordStopExplanation`, never the control tools (`operator.retryItem`, `operator.retryStoppedItem`, `operator.answerItemQuestion`, `operator.moveBacklogItem`, `operator.reportStoppedItemOutcome`, issue creation), and `operator.recordStopExplanation` accepts only the item and stop it was started for. It runs through the harness port of the steering agent's runner, so Codex and Claude Code both work; the Codex-only requirement of the scheduled Operator check does not apply. It never retries, answers or changes the item's stage, state, labels or recorded stop reason, and it holds neither the owner's nor the scheduled check's steering slot. A run that fails, times out (`stopSummaryTimeoutMs`, ten minutes by default), has an unusable runner or finishes without recording an explanation leaves no explanation and appends an `operator.stopSummaryFailed` run event with `issueId`, `stopId`, `kind` (`failed` or `timeout`) and the reason; it is never retried. The run is recorded against the item, so its Activity lists it (running, then done or failed with the reason); it is not a step of the item, so it holds no scheduler permit and never changes the item's current step. A fresh Codex run passes `--skip-git-repo-check`, because the run's scratch folder is not a Git checkout. The instructions are in `examples/config/instructions/omid.md` and the Operator skill.

- **Stop recovery.** With `web.steering.recovery.enabled`, a completed stop first goes to an Operator recovery run (issue-bound, scoped to the item and stop; the stop-explanation run stays separate). Recovery claims the stop atomically (`recovery_stops`), withholds its stopped notification (`push_withheld`) and tries up to two recorded attempts per cause (`recovery_attempts`) within `window`. Its tools are `operator.getFailureLog` (the complete failing log: a CI provider's `fullLog`, or the full script log kept under `script-logs/`), `operator.requestCiRerun`, `operator.requestDeployRerun`, `operator.startCheck`, `operator.updateBranch`, `operator.requestReview`, `operator.returnToStage`, `operator.retryStoppedItem` (now with `observation` evidence), `operator.trackExternalCause` (one tracking issue per cause key, deduplicated and restart-safe, `recovery_causes`) and `operator.handOver`. A retry needs new evidence of a kind that is observable: a base moved since recovery first saw the stop (`recovery_stops.base_sha`), a green head under the repository's `ci.ignoreChecks`, a cleared usage limit or a worker that fits the stopped stage's agent as its run would be placed. A rerun the provider accepted (`recovery_attempts.ref`) keeps the stop owned until its own run is visible, bounded by one window; other queued checks do not. No invocation starts, and none keeps running, past the window. An unusable agent falls back to `fallbackAgent`, then waits with backoff until the window ends, then hands over with "Operator unavailable". A person's retry or answer ends recovery; a hand-over releases the withheld notification of its own stop (`push_withheld` events are matched to their stop through `push_event_stops`), and clearing a stop drops only its own; a stop announced only by source labels is never recovered and its notification is released unless its transition is still pending. Run events `operator.recovery*` are run-scoped, not catalogue events. `operator.requestCiRerun` replies `deferred`, sending nothing and recording no refusal, while the check's workflow run has not completed. Four steps are added to these, each checked by Conveyor with the code host or the CI provider and never from the Operator's own text, and each carried out at most once per stop for the same target (a run, a check on a head, a branch head or a reviewed head): `operator.requestDeployRerun` reruns the failed jobs of a failed deployment run of the deploy check's `workflow` on the item's merge commit, or on a later base-branch commit the code host reports contains it; `operator.startCheck` starts a required check that has no run on the current head, through a trigger the CI provider's configuration already has; `operator.updateBranch` updates a branch the code host reports behind its base and free of conflicts, and the item goes back to its review stage so CI and review run on the new head; `operator.requestReview` sends the item back to its review stage when the code host reports a head that differs from the commit its review passed for. A commit `status` deploy check cannot be rerun and keeps its route, and a conflict is never resolved by recovery. A step whose result fails is not repeated: a failed required check on the current head keeps the return to implementation, and otherwise the stop goes to the owner with every step tried. The Operator may rerun a failed deployment and nothing more: it cannot merge, start a new deployment, change configuration or dismiss a finding. A recommended option of a stop explanation of kind `rerun-deploy`, `start-check`, `update-branch` or `re-review` is carried out by Conveyor itself, under the same verification, fences and once-per-stop limit, only while `web.steering.recovery.enabled` is on; an owner's choice of it runs the same verified step. A failed required check on the current head is itself evidence for `operator.returnToStage` to an implementation stage, with no person's message: the call passes `observation` `ci-failed` with the current head and a diagnosis of the cause, whether it is confirmed or a suspicion, and where to look; Conveyor verifies with the CI provider that a required check finished and failed on that head, and the implementation run receives every failed required check with its link and the diagnosis. A failure that only known flaky tests explain, a check that never started and a check that is still running are no reason for it and keep their routes (a rerun, an external cause or a hand-over). An item gets at most two returns for the same failing test, or for the same check when its log names no test, counted across stops and heads; a third is refused and the stop goes to the owner with the earlier returns listed.
- Repository paths are resolved and validated against configured absolute paths.
- Commands are argument arrays, not shell-concatenated strings.
- Logs redact configured secret patterns and environment values.
- MCP authorization is run-scoped and expires with the run.
- **Workers.** Other machines may join as workers only when `workers.url` is configured. They connect to a listener of its own that serves nothing but the worker protocol. A machine joins once with a single-use, expiring token and from then on proves its own Ed25519 key against a fresh challenge bound to the coordinator's address (`workers.url` or the address of its own listener, so the `ws://` loopback form of `workers.listen` works beside the public one; a proof for any other address is refused, and a join refused for its signature leaves the token usable); the database holds only public keys and token hashes. A revoked worker can never connect again. A job has at most one active lease, recorded before the worker starts it; the worker stops a job before the coordinator counts its lease as lost. Every agent run and every `script.run` step without `sandbox: false` goes to a worker; there is no `placement` setting (loading fails with an error naming its path and saying every run now goes to a worker, and `conveyor config migrate` removes it). Git, pushing, GitHub calls, logins and their relays, steps with `sandbox: false`, check scripts, legacy script stages and the Operator and stop-explanation runs stay on the coordinator. Any connected, enrolled worker may take a job of a private repository, with no `workers.machines` entry; a public repository, or one whose visibility is not known, goes only to a worker with `publicRepositories`. Machine `labels` and machine `repositories` were removed (loading fails; `conveyor config migrate` removes them). A container that the kernel killed a process of for exceeding its memory limit (its own memory accounting, never an exit code or a file named `oom`) is noticed on the worker and reported with the job's end: a `script.run` step that then fails stops the item in `needs-intervention` (the reason names the step and the limit and says to raise `settings.resources.memory`; no infrastructure retry, no `onFail` route, no return to the agent); a step that succeeds and any agent run record one `step.memoryKilled` warning in the item's history, and the next agent run's feedback says that a command of the previous run was killed for memory. The engine client of a job runs in the job's private folder, never in the working folder. A worker gets a job only when it has the architecture, the `settings.resources`, for an agent the harness and the commands of its MCP servers (its own or the image's), and a free slot. A step waits, without a deadline and with the missing capacity as its reason, and never runs on the coordinator instead. A step on a worker takes one of its slots and none of `settings.runners`; stage and repository limits still count. Such a step needs an image and a worktree, and may use no path of the coordinator; an agent's `writableRoots` are empty folders there; `config check` names each step that breaks this. The worker runs it in rootless Podman (its agent, script and run-network holder containers start with `--init`, which needs an init binary such as `catatonit`; `conveyor worker doctor` checks it; the service user's ids are kept with the `keep-id` user namespace, which a run's pod has from `podman pod create --userns=keep-id` and its containers do not name, because Podman 4 refuses `--userns` on a container that joins a pod, while a container without a pod, such as the run-network holder, gets `--userns=keep-id` itself; `conveyor worker doctor` also creates a pod and runs a container in it with the options a run uses, built by the same code, removes both and reports the engine's refusal as a failure) over its own copy of the working folder, under the same network policy; a script's changes return only when it exits 0, an agent's commits, uncommitted files and session whenever the run ends. A lost lease is an `InfrastructureError`, and no attempt starts before the previous one ended on its worker. An agent run starts the worker's own harness; its model requests and MCP calls travel to the coordinator, which adds the credentials and accepts them only for the run's own job while its lease lasts, and no login, token or other session is sent. `workspace.push` takes the agent's commits from the worker before the coordinator pushes, and the worker learns the new `origin` refs. A pi agent whose login cannot be relayed is a configuration error. A pi agent runs the pi installed on the worker, with an `openai` or `anthropic` API key or an `openai-codex` subscription that the coordinator's credential relay serves: the worker holds only the run's placeholder, never the login, and `config check` and the run's setup refuse a login that cannot be relayed with a diagnostic naming the provider. A worker that cannot stop a job within 2 minutes of its first attempt gives it up: it logs this once (the failure itself at most once a minute per job), sends `lost` (or lists it as `abandoned` in its next `hello`), and the coordinator ends the lease as `lost`, freeing its slot, and records it as `unconfirmed` (`worker_leases.unconfirmed`) so that no lease for the same job is granted on any worker until a worker connects without reporting it as abandoned (the worker restarted) or the worker is revoked. A removal of a container that does not answer counts as done only when the engine then reports the container as absent. The worker protocol version is 6. A drained worker gets no new job until it is resumed, whatever restarts in between. A worker installed as a service runs the coordinator's release: it installs a different one, newer or older, only after verifying it, finishes its jobs first, and keeps taking jobs while the release cannot be installed. A worker bounds the commits, images and package caches its jobs left, never removes what a running job uses or what no job used, and drops what belongs to a repository that is no longer configured. Its warnings and errors go to the coordinator's log, at a bounded rate. A connected worker also reports its CPU load, memory in use and free disk (with their totals) at most once a minute with its own `load` message; the coordinator validates every value against bounds, stores at most one report per worker and minute (at most 10081) for 7 days in `worker_load`, lists the latest as `load` (null when none) in `GET /v1/workers`, and never uses these values for selection, leases or any other decision. A worker also reports an optional hash of its machine's id, which feeds only `conveyor doctor` (never authorisation or placement); `conveyor worker install` refuses the account the coordinator service runs as, `conveyor doctor` fails on a coordinator with a `workers` endpoint and no connected worker of its own machine, and `conveyor worker doctor` fails when the worker's account can read the coordinator's Conveyor home. `conveyor worker doctor` names each missing prerequisite with its fix. [docs/workers.md](docs/workers.md) holds the trust model.
- UI writes, source mutations, runner starts/stops, and merges are audited.

This limits accidental damage but is not a security boundary against malicious repository code. Isolation below lists the controls and their residual risks.

### Agent network egress

A repository may declare `agentEgress` (optional; without it agents get their configured environment only): `allowLoopbackMcp` (default `true`), and `httpsHosts` (default `[]`). `httpsHosts` accepts exact lowercase DNS names only, with no wildcards, IP literals, CIDRs, ports, schemes, trailing dots or duplicates. The list is a pure whitelist: a host is reachable only when it is listed, and Conveyor refuses no listed host on its own, so keeping a code host's or item source's API (such as `api.github.com`) out of agents' reach is the operator's choice not to list it. A test database or other service a run needs is a repository `services` entry, not an `agentEgress` setting: each run starts its own, on `127.0.0.1` in its pod. The removed `agentEgress` list of host services is not accepted: a configuration that sets it does not load, the error names its path and points to repository `services`, and `conveyor config migrate` removes it. A missing package host fails closed and is added through reviewed configuration, never opened dynamically. The allowlist governs the agent's sandbox, that is every command the agent runs and its children; the harness's own connection to its model API runs outside that sandbox through a separate authenticated proxy and is not reachable from agent commands.

Every agent run starts its harness in a container of its effective image, on a worker (the bullet on imaged runs below); there is no other launch.

**Containers on the coordinator.** The Operator and stop-explanation runs, function gates, legacy agent stages and verifier checks, and the base tests of a change start in a container of the root `settings.containerRuntime` with the effective image (the root image for an Operator run, which belongs to no repository), with the same mounts, tools and routes as before and nothing else; a function gate has no network and no environment, and one that runs past its limit has its container removed by name. A run that cannot get its container is an `InfrastructureError`, and nothing falls back to the host. `conveyor config check` and `conveyor doctor` name the runs that need the runtime or an image. The pre-run MCP probe of `conveyor doctor` starts each server in a container of the image of the run that uses it, and reports it as not checked when that run has no runtime or image.

Every Codex agent process (and every Claude Code agent process under `agentEgress`; every `agent.run`, legacy verifier check, and steering run) executes in a container of its effective image. The run mounts only its worktree, private run home and scratch, artifacts, configured writable roots, the narrow Git administrative paths required by that linked worktree, resolved runtime files (plus a standalone agent release root, `<root>/bin/<name>` beside a regular `<root>/codex-package.json`, mounted read-only as a whole; `~/.codex`, other releases, `auth.json` and sessions stay hidden), and resolver and CA files. A private tmpfs is mounted at `/tmp` in every variant (fresh, resumed, with or without egress, read-only included), never the host `/tmp`. Egress configuration adds the allowlists of the run network and its loopback forwards; it does not widen the filesystem view. Only the worktree, its Git administrative paths, existing configured writable roots, and the run's private paths are writable (nothing but the private paths under `read-only`); a container that cannot be started fails the run as an infrastructure error.

- `src/isolation/egress-proxy.ts`: a CONNECT-only proxy on a Unix socket. Only `CONNECT <exact allowed host>:443` is served; plain HTTP is 403, a missing or wrong `Proxy-Authorization` token is 407, IP-literal targets are 403, and DNS is resolved by the proxy, which refuses (403) any answer in loopback, private, link-local, CGNAT, unique-local, multicast or unspecified ranges and then dials the resolved address itself. Every CONNECT is evaluated independently, so every redirect hop is checked.
- `src/isolation/bridge.ts` runs in the run network's holder container: it listens on `127.0.0.1:<port>` for each forward and pipes each connection to the corresponding Unix socket. `src/isolation/run-ports.ts` plans the ports and the proxy environment (`NO_PROXY` and `no_proxy` always list `127.0.0.1`, `localhost` and `::1`, so loopback traffic stays inside the container and never reaches the egress proxy).
- Two proxies per run live under `<artifacts>/<runId>/net/` and are closed when the run ends: the data plane (the repository's `httpsHosts`) for commands, and the control plane (the runner's `controlPlaneHosts`, default `chatgpt.com`, `api.openai.com`, `auth.openai.com`, protected by a random per-run token) for Codex itself. Codex's own `HTTPS_PROXY` is `http://conveyor:<token>@127.0.0.1:<port>`; commands it runs receive the data-plane proxy through `-c shell_environment_policy.exclude=[...]` and `-c shell_environment_policy.set={...}`, and `-c sandbox_workspace_write.network_access=true` lets them reach the loopback bridge (the container and the proxy are the enforcement, identical for read-only and workspace-write runs).
- With `allowLoopbackMcp`, the service serves `/internal/mcp` (only) on a Unix socket `<artifacts>/mcp.sock`; the bridge forwards the exact web port to it. No other host loopback service is visible in the container.
- The bridge receives only the specific data-plane, control-plane and MCP sockets that this run needs. No parent directory bind reveals a host socket, sibling worktree, another checkout, or another run's artifacts.
- Residual risk: a process running as the same user can read the control-plane token from `/proc/<codex pid>/environ`, and Codex's own shell-policy handling is trusted to keep proxy variables out of commands. The token only authenticates a proxy that reaches the model hosts and dies with the run. The `shell_environment_policy` and `sandbox_workspace_write.network_access` keys follow Codex's documented configuration and were not exercised against a live Codex run; run `scripts/check-agent-egress.ts` and one canary agent run before relying on them.
- Residual risk: traffic to an allowed host is an opaque TLS tunnel. An agent, or a malicious dependency it installs, can send data to any allowed host (for example a package registry that accepts requests with arbitrary paths); the allowlist limits where, not what.

- Claude Code agents get the same isolation, and always run in the namespace with a host credential relay, with or without `agentEgress` (without it the data-plane allowlist is empty). `ANTHROPIC_BASE_URL` is the relay's loopback endpoint and `CLAUDE_CODE_OAUTH_TOKEN` only a per-run placeholder; the real token, API key (sent upstream as `x-api-key`) or the access token in the service user's `.credentials.json` stays on the host, and that login file is masked inside the sandbox while the rest of `configDir` (session data for `--resume`) stays writable. With `agentEgress`, every fresh or resumed `claude` process is started in a container on the run network, with its per-run sockets under `<artifacts>/<runId>/net/`; if the network or sockets cannot be set up the run fails before `claude` starts. Claude Code's own `HTTPS_PROXY` is the token-protected control-plane proxy limited to the `claude-code` runner's `controlPlaneHosts` (default `api.anthropic.com`, `console.anthropic.com`, `platform.claude.com`, `claude.ai`; the same strict host validation as the Codex runner). Its `Bash` commands run through `CLAUDE_CODE_SHELL_PREFIX`, an `env` prefix that replaces the proxy variables with the data-plane proxy (`httpsHosts` only) and unsets `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`; the prefix never contains the token. `WebFetch` and `WebSearch` stay off unless the agent has `network: true`; when on, they run in the Claude Code process and so reach only the control-plane hosts. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is set so telemetry does not need extra hosts. The MCP grant uses the same loopback forward when `allowLoopbackMcp` is true. Filesystem confinement is unchanged. Residual risk: a same-user process can read the control-plane token and the relay placeholder from `/proc/<claude pid>/environ` (the placeholder only reaches the model API through the relay), and the command separation relies on Claude Code honouring `CLAUDE_CODE_SHELL_PREFIX` for every `Bash` command; the prefix behaviour was not exercised against a live Claude Code run, so run the operator check below and one canary run.
- pi agents get the same isolation. With `agentEgress`, every fresh or resumed `pi` process is started in a container on the run network, with its per-run sockets under `<artifacts>/<runId>/net/`; if the network or sockets cannot be set up the run fails before `pi` starts. pi's own `HTTPS_PROXY` is the token-protected control-plane proxy limited to the pi runner's `controlPlaneHosts`, else the default hosts of its `provider` (`anthropic`: `api.anthropic.com`, `platform.claude.com`; `openai`: `api.openai.com`, `auth.openai.com`; `openai-codex`: `chatgpt.com`, `auth.openai.com`, the latter not for a relayed subscription, whose token the coordinator refreshes; `google`: `generativelanguage.googleapis.com`; `openrouter`: `openrouter.ai`); a pi runner used by an agent of a repository with `agentEgress` with neither is a configuration error naming the runner (`github-copilot` has none: its runner lists `api.github.com`, where pi refreshes its token, and its plan's Copilot host). pi 1.5 runs each bash command as `<shellPath> -c "<shellCommandPrefix>\n<command>"` with its own environment; Conveyor's prefix is `. '<artifacts>/<runId>/net/command-environment' || exit 126`, a file bound read-only that unsets `PI_CODING_AGENT_DIR` and the harness entry's environment variables and exports the data-plane proxy variables, so commands reach only `httpsHosts` and a command whose file cannot be read never runs. pi starts MCP servers without a shell and with its own environment, so each server in the run's `mcp.json` is started as `<shell> -c '. "$0" && exec "$@"' <file> <command> <args…>` and gets the same environment as commands. Residual risk, as for Claude Code: the token is readable from `/proc/<pi pid>/environ`, and the separation depends on pi applying `shellCommandPrefix` to every bash command.
- A relayed pi subscription login (`openai-codex`) is served by the same credential relay under two limits that are provider-neutral relay options set by pi's routing: only `POST /codex/responses` is forwarded (every other request is a 403, answered after the placeholder check and before any credential is read or refreshed), and the `chatgpt-account-id` request header is set on the coordinator from the resolved login, replacing any value the run sent. The coordinator refreshes an expired token itself, once per `auth.json` however many runs meet it, and fails the model request with a 502, without contacting the backend, when the refresh fails.
- A repository may declare `agentToolchainPaths: { paths: [absolute…] }` (strict; independent of `agentEgress`). Symbolic links are resolved, and the real directory is mounted read-only in every Codex, Claude Code and pi run; it never becomes writable, and `writableRoots` keeps its separate write-cache meaning. An entry that equals, lies within, or is an ancestor of a protected service location (Conveyor home, configuration, state, logs, worktrees, artifacts, repository checkouts, runner config directories, credential roots including `~/.codex`, `~/.claude` and `~/.pi`) is rejected at configuration load and again before each run. A path that cannot be mounted fails the run before any agent command starts.
- An MCP server (`settings.mcpServers`, at any level) may declare `toolchainPaths: [absolute…]`, the directories its command needs. They are mounted read-only, like `agentToolchainPaths` and under the same protected-location rule (rejected at load and before each run, naming the server), but only in runs that resolve that server; they are not passed to the harness. `config check` warns, per repository, stage and server, when a resolved server's command resolves outside `/usr`, the repository's `agentToolchainPaths` and the server's own `toolchainPaths`.
- An `agent.run` whose effective image is set (`settings.image` of the root, repository or native stage, most specific as a whole object) starts its harness in a container from it on a worker; an `agent.run` without an image is a configuration error, and nothing is started on the host for it, not even by the pre-run MCP probe. The harness executable (and its standalone release directory), the Conveyor MCP command and each MCP server command are mounted read-only from the host at their resolved paths as explicit grants, never from Conveyor's own state; the image supplies compatible libraries. The working folder is `/workspace`, `writableRoots` and `toolchainPaths` are mounts, and the container joins the run network's holder (data-plane and control-plane proxy, credential relay, MCP route as loopback ports), never the host network. Any failure to prepare the image, set up the network, make the harness available or start the container is an infrastructure error retried under `settings.retries`, and nothing falls back to the host. See `docs/configuration.md`.
- A run always has the holder's network (empty allowlists without `agentEgress`), and a login that cannot be routed through the credential relay fails its setup. Confinement needs the container engine and fails closed when the container or a required mount cannot be established.
- Residual risk: the sandbox has not yet been exercised against a live Codex run; that live smoke run is a prerequisite of the canary (`docs/migration.md`).
- Operator verification: `bun scripts/check-agent-egress.ts <repository-id> --config <conveyor.yaml>` (real network; not part of `bun test`). With `--runner <claude-code-runner-id>` it also launches probes as the Claude Code runner does: the process reaches its control-plane host and no other, its commands reach only `httpsHosts`, and an unlisted host (`api.github.com` unless the configuration lists it, else `example.com`), direct IPs and credential leakage are refused. It restores the repository's dependencies in the sandbox with an empty cache, requires an unlisted host and direct IP connections to fail, and lists every host the proxy refused so the allowlist can be completed.

## 20. Definition of done for v0.1

V0.1 is complete when a configured GitHub issue can demonstrate this path after a service restart at any point:

1. Adding `conveyor` enrolls it, creates a clean worktree, and places it in the global backlog.
2. A configurable refinement agent creates verified acceptance criteria, labels, dependencies, and optional refined children.
3. A child or leaf progresses through arbitrary configured script/agent stages in a worktree.
4. Every stage runs its actions and then its deterministic exit gate; a failed gate returns actionable feedback to the correct stage within the configured retry and return limits.
5. A structured question pauses without occupying a runner and can be answered in the UI.
6. `change.ensure` opens one PR after implementation, required CI gates it, and a read-only reviewer records criterion approvals and findings at the current head; the review gate checks findings, approvals, the CI head and mergeability.
7. `change.merge` squash-merges only the reviewed head after the review gate passes.
8. Repository-specific post-merge stages deploy/verify or explicitly skip.
9. An ordinary issue becomes done, and becomes closable if GitHub did not close it. A completed active roll-up parent is instead closed with GitHub's `completed` reason.
10. Parent roll-ups, dependency eligibility, label-state precedence, pause/reactivation, purge and re-onboarding, crash recovery, status comments, live UI state, logs, cleanup, and cost totals behave as specified.
11. Conveyor never closes an ordinary issue and never modifies the repository's primary checkout; it closes only active completed roll-up parents as specified above.

## 21. Implementation order

1. Config loader/schema, SQLite migrations, event journal, and repository registry.
2. GitHub source adapter, webhook verification, reconciliation, labels, and status comments.
3. Scheduler, concurrency permits, durable attempts, process supervision, and retry recovery.
4. Worktree manager and generic JSON-process runner.
5. Scoped MCP server and Codex runner.
6. Configurable task-chain stages, exit gates, feedback routes, scripts, and questions.
7. Hierarchy, dependencies, global queue ordering, PR creation, review, and squash merge.
8. Minimal server-rendered UI, SSE updates, login, steering, logs, and cost reports.
9. Cleanup/finalization, systemd packaging, Cloudflare Tunnel documentation, and end-to-end restart tests.

## 22. Reference interfaces

- Codex non-interactive execution: <https://learn.chatgpt.com/docs/non-interactive-mode>
- GitHub subissues API: <https://docs.github.com/en/rest/issues/sub-issues>
- GitHub issue dependencies API: <https://docs.github.com/en/rest/issues/issue-dependencies>
- GitHub webhook events: <https://docs.github.com/en/webhooks/webhook-events-and-payloads>
- Bun SQLite: <https://bun.com/docs/api/sqlite>
- Model Context Protocol TypeScript SDK: <https://github.com/modelcontextprotocol/typescript-sdk>

## 23. Distribution and operation

- **Release:** one Bun-compiled executable per supported platform (Linux x64; arm64 when its tests pass), embedding the runtime, dashboard and assets, result schemas, packaged defaults, the MCP server and the sandbox bridge (internal subcommands `__mcp` and `__bridge`). Releases are GitHub releases cut from `vX.Y.Z` tags with `checksums.txt` and `install.sh`; external tools (Git, GitHub CLI, a container engine, agent CLIs, the repositories' build tools, and an interpreter for each operator script) remain prerequisites that `conveyor doctor` reports.
- **Locations:** the installed releases (`<prefix>/versions/<version>`, `<prefix>/current`), the Conveyor home (configuration, credentials, state, logs, artifacts, worktrees, backups) and the managed repositories are independent. Upgrades never change configuration or credentials; uninstalling the service keeps the home and the releases.
- **Control:** the CLI reaches the running service through `<home>/run/control.sock`, usable only by the service account, and calls the same operations as the dashboard; it never edits the database behind the engine.
- **Accounts:** no default password; `conveyor init` seeds the first administrator only while no account exists; the session secret is generated once beside the database unless configured.
- **Logging:** service logs (stdout/stderr and `<logs>/conveyor.log`, JSON lines, rotated) carry repository, item, stage and run, and are redacted; run history stays in the database and run artifacts, pruned only by `settings.retention` and only for closed or done items. Superseded context-history versions of an item that is closed at the source, done, without an open pull request or pending question are pruned after `settings.retention.contextHistory` (default 30 days since it became done); its highest version, current context, journals and stage epochs stay.
- **Drain, upgrade, rollback:** a drain stops admission while running work finishes. An upgrade stages and verifies a release, validates the configuration with it, drains, backs up the state, switches `<prefix>/current` and restarts under systemd, then verifies the new release; an upgrade requested by Conveyor's own stage does not wait, so its stage ends before the switch. A rollback returns to the previous recorded release and requires restoring the pre-upgrade backup when the database was migrated; an older release refuses a newer schema.
