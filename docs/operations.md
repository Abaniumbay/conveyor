# Installing and operating Conveyor

This guide takes a Linux machine from nothing to a running Conveyor service, and covers day-to-day
operation, troubleshooting and upgrades. Every command is in the [command reference](cli.md), and
the configuration is described in [configuration.md](configuration.md).

Three locations stay independent:

1. **The installed executable:** `<prefix>/versions/<version>/conveyor`, with
   `<prefix>/current` pointing at the release that runs, and `conveyor` on `PATH` linked to it.
2. **The Conveyor home** (default `~/.conveyor`): configuration, credentials, state, logs,
   artifacts and worktrees.
3. **The managed repositories:** existing Git checkouts (for example `~/codes/<repo>`) that the
   configuration points at.

Upgrades replace only the first. Uninstalling keeps the second and third.

```text
~/.conveyor/
├── config/            conveyor.yaml and included files; may be your private configuration repository
│   ├── conveyor.yaml
│   ├── secrets.yaml   git-ignored, referenced with !secret
│   └── repositories/  one file per repository
├── state/             conveyor.sqlite, session-secret, releases.json, builtin/
├── logs/              conveyor.log (rotated)
├── artifacts/         per-run artifacts
├── worktrees/         per-item Git worktrees
├── backups/           state saved before each upgrade
└── run/               control.sock (the CLI's connection to the running service)
```

## Requirements

- Linux on x64 or arm64 with glibc (Alpine and other musl systems are not supported).
- Git, and the [GitHub CLI](https://cli.github.com/) authenticated for the managed repositories.
- `bash`: Conveyor sets every agent's `SHELL` to it, whatever your login shell is, so agents build bash command strings on any host. `conveyor doctor` reports a missing bash.
- Docker or Podman, set as `settings.containerRuntime`, and an image (`settings.image`): every agent run, sandboxed script step and MCP server probe starts in a container of that image, and the Operator and stop-explanation runs, function gates, legacy agent stages and verifier checks, and the base tests of a change start in a container there and fail as infrastructure errors without one.
- For the packaged default configuration, both Codex and Claude Code installed for `conveyor
  doctor` to pass. Sign in to both before running packaged agents. Codex performs refinement;
  Claude Code is the first reviewer and the implementation fallback when Codex cannot run. A
  custom agent configuration instead requires every CLI its configured harnesses use, signed in
  before its agents run.
- Whatever the managed repositories need to build and test.
- Bun only if your operator scripts are TypeScript or JavaScript run without an `interpreter`.
  Conveyor itself does not need it.

Run Conveyor under a non-root account. Use a dedicated one, or your own, as long as it owns the
home and the install prefix and holds the GitHub and agent sign-ins.

## 1. Install

As the account that will run Conveyor:

```sh
curl -fsSLO https://github.com/Abaniumbay/conveyor/releases/download/v0.4.1/install.sh
sh install.sh --version v0.4.1        # omit --version for the latest release
conveyor --version
```

`install.sh` picks the archive for this CPU and verifies its SHA-256 against the release's
`checksums.txt`. It installs into `~/.local/share/conveyor/versions/<version>` and links
`~/.local/bin/conveyor` (as root: `/opt/conveyor` and `/usr/local/bin`; choose with `--prefix` and
`--bin-dir`). For an offline machine, download the archive, `checksums.txt` and `install.sh`
elsewhere, then run `sh install.sh --archive <file> --checksums checksums.txt`.

## 2. Create the home and the first administrator

```sh
conveyor init
```

`init` creates `~/.conveyor`. It writes a starter `conveyor.yaml` that includes the packaged
defaults, an empty `secrets.yaml` (mode 0600) and a `.gitignore` entry for it, and asks for the
dashboard administrator's username and password (the password is not echoed). There is no default
password. Without a terminal, pass both:

```sh
conveyor init --admin-username admin --admin-password-file /run/secrets/conveyor-admin   # or - for stdin
```

`init` is safe to repeat. It never replaces a file and creates the administrator only while no
account exists.

**Private configuration repository:** to keep the configuration in Git, clone it to
`~/.conveyor/config` before running `init`; `init` then keeps its files and only adds what is
missing. Commit everything except `secrets.yaml`. Configuration changes and application upgrades
are separate: pull configuration changes with Git, then restart (`conveyor service restart
--drain`).

## 3. Add repositories

Each managed repository is one file in `config/repositories/`, named by its id. The repository
folder must be an existing clone:

```yaml
# ~/.conveyor/config/repositories/meal-planner.yaml
items: github
code: github
ci: { provider: actions, mode: required }
address: owner/meal-planner
folder: ~/codes/meal-planner
agentEgress: { allowLoopbackMcp: true, httpsHosts: [registry.npmjs.org] }
overrides:
  stages:
    deploy:
      actions:
        deployScript: { with: { script: ../stages/deploy-meal-planner.ts, recovery: reconcile } }
    verify:
      skip: true          # this repository runs no verify step
```

Every repository follows the installation's one `stages:` list (`stages: !include builtin:stages.yaml`
in `conveyor.yaml`). `overrides.stages.<stageId>` changes one task of a stage, and `skip: true` lets
items pass through a stage without running it; see
[Configuration](configuration.md#installation-stages-overrides-and-skip). A configuration that still
uses `pipelines:` follows [Migrating from pipelines](configuration.md#migrating-from-pipelines).

## 4. Authenticate and check

As the same account:

```sh
gh auth login
codex login          # required by the packaged default for refinement
claude auth login    # required by the packaged default for review and fallback implementation
conveyor doctor
conveyor config check
```

`doctor` checks the home and the configuration. It also checks Git, the GitHub CLI's
authentication, the container runtime and images, every harness and script interpreter the loaded configuration
uses (so a custom agent configuration changes which harness executables it checks; it does not
validate Codex or Claude Code sign-in), each repository checkout, the dashboard account and the
listen port.
It also starts each MCP server a repository's runs start (`mcpServers`, such as a code index) once per
repository, in a container of the image of the run that uses it (through the root `settings.containerRuntime`, with that run's mounts and network policy), and sends it `initialize`. Without a container runtime or an image for that run, the server is reported as not checked (a warning that names the setting to set) and is never started on the host. The server is the
repository's resolved definition (command, args, env), so the same name with different settings in two
repositories is probed twice, and a server a repository removed with `false` is not probed there. A server
that exits or does not answer in its `startupTimeoutSec` (10 seconds by default) is a failing check naming
the repository and the server, with the server's stderr tail. The probe gets that repository's resolved
toolchain directories, its egress policy when it sets `agentEgress`, and the writable roots of its
write-capable runs that exist (a run also adds its worktree paths). `conveyor config check` lists the same
servers per stage and agent (`mcp servers:`).
When the root sets `settings.containerRuntime`, doctor reports a `container runtime` check: it passes only for an engine that a run accepts, so Docker must use a daemon without user-namespace remapping and not in rootless mode, and Podman must run rootless; a missing engine fails with an install hint, and an unreachable or unsuitable one with a hint to set it up. For every distinct image reference configured at any level with `settings.image`, doctor reports one `container image <reference>` check that uses the same preparation as a run and names the reference and the host platform when it fails: an image that does not resolve for the host platform fails, and one that requires another platform fails naming both; without `settings.containerRuntime` at the root every image reference fails, with a fix to set it. When neither `settings.containerRuntime` nor `settings.image` is set and no run needs a container on the coordinator, these checks do not run and no container engine is asked. When a run does need one (the Operator and stop-explanation runs, a function gate, a legacy agent stage or verifier check, or base tests), a missing `settings.containerRuntime` fails the `container runtime` check and the detail names those runs; an engine that cannot be used names the runs that cannot start. `conveyor config check` reports the same runs, and a missing image, as errors.
It also warns about each resolved toolchain path (naming the repository) and each resolved writable root of a write-capable agent (naming the agent) that does not exist on the host; nothing is reported when they all exist, and doctor never creates them.
For repositories that configure `refinement`, it
also reads (never writes) whether the GitHub credentials can read the organization's issue types and
issue fields and write them on the repository. Each failure comes with the fix. Agent sign-ins are
separate from the dashboard administrator.

Effective Codex confinement: Conveyor's wrapper is always Codex's only sandbox, with or without
`agentEgress`. Codex starts with its own sandbox disabled (`danger-full-access`) in every launch (fresh,
resumed, steering and legacy verifier runs), so it never starts a nested user namespace, and the agent's
access mode is enforced by the wrapper's mounts: `read-only` mounts the worktree and Git metadata
read-only, `workspace-write` makes the worktree, Git metadata and configured writable roots writable.
Every confined run has a private, writable `/tmp`. Without `agentEgress`, network access for Codex and
its commands is unrestricted, as for Claude Code; commands of a `workspace-write` run no longer get the
network block of Codex's own sandbox. `agentEgress` remains the way to restrict the network.
A `danger-full-access` agent without `agentEgress` has only a private `/tmp`.

### Test databases for agents

Declare the test database as a repository service (see [Services](configuration.md#services)), for
example `postgres` from the `postgres:18` image with a readiness check and its connection URL in
`values`, and list it in `settings.services` of the stages and steps that need it. Each run starts its
own database in its pod, reached on `127.0.0.1:<port>`, so nothing is shared between runs, nothing is
provisioned on the host, and nothing persists between runs. Agents never receive the Docker socket.

Verify with `bun scripts/check-agent-egress.ts <repository-id> --config <conveyor.yaml>`: it requires
the Docker socket to be refused from inside the container, along with the other probes below.

For a Claude Code runner add `--runner <runner-id>`: it launches probes the way the runner does and
reports that the process reaches its control-plane host (`controlPlaneHosts` on the runner, default
Anthropic's hosts) and no other, that its commands reach only `httpsHosts`, and that a host the configuration does not list
(`api.github.com` unless listed, else `example.com`) and direct IP connections are refused. Commands are launched as `"$CLAUDE_CODE_SHELL_PREFIX" '<command string>'`,
the way Claude Code runs them: the prefix is the path of one per-run wrapper script, never a command line,
and it receives exactly one argument, a command string, which it runs with `$SHELL -c`; Conveyor
sets `SHELL` to bash for every agent run. Claude Code launches MCP servers the same way.

Those probes do not start the real CLI, and the output says so. **Before turning on `agentEgress` for
Claude Code agents, run the check with `--live`:**

```sh
bun scripts/check-agent-egress.ts <repository-id> --config <conveyor.yaml> --runner <runner-id> --live
```

It starts the real Claude Code CLI inside the run's namespace with the runner's sign-in, as a real run
does: the runner's `configDir` (else `CLAUDE_CONFIG_DIR`, else `~/.claude`) is `CLAUDE_CONFIG_DIR`,
mounted writable with its `.credentials.json` masked, and the runner's `settings.environment` (such as `ANTHROPIC_API_KEY`) is passed from your environment to the host-side credential relay, never to the container.
**Run it as the account the service runs as**, with the same `PATH`, so it finds the same `claude` and
sign-in; a CLI that is not signed in fails the check as "the Claude Code CLI is not signed in". It runs
the runner's configured `command`; if that is not installed the error names it and the `PATH` searched. The CLI is started with a prompt that runs one `Bash`
command against an allowed host and one against a refused host, and fails unless the first succeeds
and the second is refused.

For a pi runner, `--runner <runner-id>` launches the probes the way the pi runner launches pi: the
process must reach its control-plane host (the runner's `controlPlaneHosts`, else its `provider`'s
default hosts; the check stops if it has neither) and no other, and its commands, run as pi 1.5 runs
its bash tool (`"$SHELL" -c "<shellCommandPrefix>"'<newline><command>'`), must reach only `httpsHosts`,
be refused an unlisted host, direct IPs and the control plane, and see neither `PI_CODING_AGENT_DIR`,
the variables of the harness entry's `settings.environment` (or the deprecated `credentialVariables`), nor the control-plane credential. **Before turning on `agentEgress`
for pi agents, run it with `--live`** as the account the service runs as: it starts the real pi CLI
in the run's namespace with the runner's sign-in, as a real run does (a private copy of the `auth.json`
and `models.json` of the runner's `configDir`, else `PI_CODING_AGENT_DIR`, else `~/.pi/agent`, with
the harness entry's `settings.environment` (or the deprecated `credentialVariables`) from your environment for the pi process only; a login pi refreshes
is copied back), with the model of the first agent on that runner, and asks it to run four bash
commands: one against an allowed host, one against a refused host, one against its control-plane host
and one that checks its environment. It fails unless pi's model answers, the first and last commands
succeed and the other two are refused; a pi that is not signed in fails as "pi did not reach its model"
with pi's error.

Against an installed home, whose `conveyor.yaml` uses `!include builtin:…`, pass the home so the
built-in includes resolve:

```sh
bun scripts/check-agent-egress.ts <repository-id> --config ~/.conveyor/config/conveyor.yaml --home ~/.conveyor --runner <runner-id>
```

## 5. First run

```sh
conveyor serve
```

This runs in the foreground, logging to the terminal and to `~/.conveyor/logs/conveyor.log`. Open the
dashboard at the printed address (`http://127.0.0.1:7788` by default; put a reverse proxy with HTTPS
in front for remote access, and set `web.publicUrl`). Stop it with Ctrl-C.

## 6. Run it as a service

```sh
sudo conveyor service install --account "$USER"
sudo conveyor service start
conveyor status
```

`service install` writes `/etc/systemd/system/conveyor.service` and enables it. It runs
`<prefix>/current/conveyor serve` as the account, with the home, configuration, `HOME` and `PATH`
recorded in the unit, so nothing depends on a shell's directory or environment. The home and the
install prefix must belong to the account; `install` says which `chown` to run if not. If the agent
CLIs are not in `~/.local/bin`, `~/.bun/bin` or the system directories, pass `--path`.

| Command | Effect |
| --- | --- |
| `sudo conveyor service start` | Starts the service and waits until it answers. |
| `sudo conveyor service stop --drain` | Stops admitting work, waits for running work (`--timeout`, default 30m), then stops. Without `--drain`, running agent work is interrupted and resumes after the next start. |
| `conveyor service restart --drain` | Drains, then the service exits and systemd starts it again. Needs no `sudo`. |
| `conveyor service restart --drain --reason "apply config change"` | Same, and the text (at most 500 characters; also accepted by `service stop --drain`) is the reason the dashboard's drain notice and `conveyor status` show instead of "service stop or restart". |
| `conveyor service status` | The unit's state and the running service. |
| `sudo conveyor service uninstall` | Removes the unit. The home and installed releases are kept; delete them yourself only if you no longer need them. |

## Environment checks

A repository can say what its working environment needs, and Conveyor checks it before items use it. A missing part shows up once, as one problem of the repository, instead of stopping item after item.

```yaml
repositories:
  app:
    requires:
      commands:
        dart: ">=3.4"          # a version range, or `any`
        npm: any
      hosts:
        - registry.example.com  # must be reachable under the run's own network rules
      services:
        - postgres              # a repository `services` entry that must become ready
      memory: 8GiB              # the least memory the worker must have
    services:
      postgres:
        image: { reference: "docker.io/library/postgres:18" }
        ports: [5432]
        readiness: { command: ["pg_isready", "-h", "127.0.0.1"], timeout: 60s }
```

Ranges are space-separated comparators that must all hold: `>=1.0.0 <2.0.0`, `^1.2`, `~1.2.3`, `=1.2`, `>1.2.3`. A range that does not parse, or a required service the repository does not declare, fails `conveyor config check`.

When the container engine fails to prepare the image or start the sandbox, the Repositories page shows the engine's full message beside the short reason, with secrets removed: the repository's configured secrets and any credential Conveyor recognises are replaced by `[redacted]`, and the unredacted message is never stored. The item's status, the text posted on GitHub and push notifications show only the short phrase (for example "the engine reported an error that is not listed here; see the worker's log"), because the full message never leaves the dashboard.

What the pipeline needs anyway is always checked, with no declaration: the image, the sandbox and Git and, for an agent, whether its harness starts and, for a Codex harness, whether its login still works (a login that the harness's endpoint refuses is reported as expired; one that cannot be asked claims nothing). Each check also asks the worker which image id its engine selects for the image: a different id than the one last checked is checked again before work uses it.

A check runs where the work runs: on a connected worker that could take the repository's jobs, in a container of the repository's image, started through the same launch as the job it stands for (a script step's for the script environment, an agent run's for the agent environment: its sandbox, resources, network rules and services) over an empty working folder. A host counts as reachable when the network rules let a connection through to it and something there answers. The coordinator never runs it, and a worker of an earlier release that does not know the check gives an inconclusive result. It runs when the service starts, when the repository's run configuration changes, when an eligible worker connects, 24 hours after its last completed check and every 5 minutes while a problem is open. A job that is first to use an environment waits for that environment's check. A check that is not done after 2 minutes ends inconclusive: it never fails a job and never resolves an open problem.

The script environment uses the repository's `settings.image` and the agent environment its `settings.agentImage` (or `settings.image` without one). An agent environment is probed once for each kind of agent job the stages name, that is a harness with its workspace access and network rules. Each probe runs on the workers that have that harness, mounts the working folder as that job does, and a job meets the verdicts of the harnesses it may start.

A confirmed failure is one problem of the repository. Items that need the failed part wait, with the reason in their status; waiting is not a stop and counts in no stop report. Work that does not need it goes on. Each problem is reported once, when it is confirmed: as the `environment.problemReported` event and as a web push notification (category `environment`, to every account with a push subscription) naming the repository and the failed prerequisite, and not again when another item starts waiting, when a repeat check confirms it, or after a restart. When a recheck passes the last failed part an item needs, the item resumes by itself, unless a person paused it.

The Repositories page shows each repository's check status and, for an open problem, the failed prerequisite and what was observed. `conveyor doctor` lists the state of every repository while the service runs, also one that was never checked.

## Harness logins

A harness login that expired or was refused is recognised from the harness's own output, not guessed: a Codex run whose output contains `Failed to refresh token status=401`, and a Claude Code run whose output contains `OAuth session expired and could not be refreshed` (or whose host-side login refresh was refused), fails as a login failure, not as an ordinary process failure. A usage-limit message beside the same noise stays a usage limit. The failure message names only the harness, never a token or the output's credential text.

Conveyor then marks that harness as unavailable for every item, and no run starts on it. An item whose agent list has another agent on a working harness falls back to that agent and says so in its conversation. An item with no such agent waits with the reason `Waiting for the codex login` (or the harness's name): it is no error and no stop, it uses none of the `settings.retries` attempts, and it counts in no stop report. This differs from the environment checks above, which look at one repository's worker; a harness login is one state for the whole service and is kept in memory, so a restart starts clean and the next failing run marks the harness again.

Conveyor checks the login every 5 minutes. A Codex login is asked of its endpoint; a harness that cannot be asked (Claude Code) is let through for one trial run after the interval, and a trial that fails again makes the harness unavailable for another interval. Once a check finds the login working, or the trial run works, every item waiting for the harness continues by itself, with no retry or resume from a person. Renewing the login (for example `codex login` or `claude login` on the host) is all the owner has to do.

The owner gets one notification for each time a harness's login starts failing, as a web push notification (category `environment`) naming the harness, however many items wait; it is not sent again while the login keeps failing, and not per item. The dashboard's **System attention** list shows the harness, since when and how many items wait, and the line disappears when the login works (see [the dashboard](dashboard.md)).

## Closed items and recovery

When GitHub closes an enrolled or paused item, Conveyor resolves it from the closure delivery. If its current Conveyor change is confirmed merged, including a merge performed by a person, Conveyor records that merge and continues at the configured post-merge stage. If no current merged change exists, Conveyor removes only its own enrollment and control labels, preserves unrelated labels, records `closed without a merged change` in the item's Journey, and removes the item from the Board.

The same rule is a safety net in the regular recovery loop: once a visible stopped, blocked, paused, or closed item's projected stage or state has remained unchanged for one hour, Conveyor reads the issue once. An open issue is otherwise untouched. The recovery pass reads a current change only for a closed issue, and all source-label removal is durable and retryable. A paused repository performs no recovery writes; pending cleanup resumes when the repository is resumed.

When a drain times out, nothing is stopped and admission resumes; `--force` goes ahead anyway.

`GET /health/live` is public, for process supervision and load balancers. Its JSON response is
`{ "status": "live", "version", "commit" }`, identifying the running release. `GET /version`
is also public and returns `{ "service": "conveyor", "version", "commit", "builtAt" }`; in a
source checkout, `commit` is `"development"` and `builtAt` is `null`. Readiness, operational data
and the dashboard require a signed-in account.

## Day to day

```sh
conveyor status                       # versions, paths, dashboard URL, health, capacity, stopped items, long source waits, disk use
conveyor board                        # every item with its stage and state
conveyor item show conveyor:90        # its stage, live wait or queue reason, concrete blocker, and recovery actions
conveyor item history conveyor:90     # stage transitions
conveyor item logs conveyor:90 --follow   # agent events, tool calls and checks
conveyor item retry conveyor:90 --note "rotated the key"
conveyor item pause conveyor:90       # adds conveyor:paused; resume removes it
conveyor item promote conveyor:90     # it goes first for every free slot; unpromote takes it back
conveyor questions list
conveyor questions answer <id> <answer>
conveyor logs --level warn --since 1h --follow
```

### Promoting an item

When one item has to be done as soon as possible while many others wait, promote it instead of pausing the others: on the item's page in the dashboard use **Promote** (a superuser account; **Undo promotion** takes it back), or run `conveyor item promote <item>` and `conveyor item unpromote <item>`. A promoted item goes first wherever items wait for their turn: for a runner, for a slot of its stage or repository, for a free worker slot and for an in-progress slot of its repository (`inFlight`). It stays first through all its stages until it is done or you undo the promotion, and a restart keeps it. When several items are promoted, the one promoted first goes first; promoting an item again changes nothing, and promoting it again after undoing it puts it behind the promoted items.

A promotion changes who gets the next free slot and nothing else. It never stops running work, never exceeds `settings.runners`, a stage's or repository's `concurrency` or `inFlight`, and it does not make an item run before its dependencies are met: the item page and `conveyor item show` say that the promoted item waits for a blocker and name it by number, so that you can promote the blocker too. The board marks a promoted card, the item page shows **Promoted**, and the state is Conveyor's own: no label or issue change is made on GitHub.

Conveyor leaves ordinary completed issues open and marks them `conveyor:closable` for an owner or
normal pull-request closing reference. The only direct source close is an active roll-up parent
after every nested descendant is complete; it receives GitHub's `completed` reason. A paused
or already closed parent is never closed by this reconciliation. If an outage makes
that close uncertain, the recorded source mutation remains visible in the item's history until a
later reconciliation can verify the source state safely.

These commands talk to the running service through its home's `run/control.sock`. Only the service
account (and root) can open it, and the commands use the same operations, with the same checks, as
the dashboard. For `service start`, `stop`, `restart`, and `status`, `--unit` selects a systemd
unit (default `conveyor`). Their home is selected by `--home`, then `CONVEYOR_HOME`, then the
selected unit's recorded home. An explicit home that belongs to another installed unit is refused
before the command contacts or changes a service; select that unit with `--unit <name>`. `--config`
overrides only the configuration path. `upgrade` and `rollback` can still use an explicit home
without a matching installed unit. For other commands, run them as the account (`sudo -u <account>
conveyor status`) or pass `--home`. Add `--json` for scripts. Exit code 4 means the service is not
running, and 5 means it refused the request (the reason is printed).

## Performance baseline

Use this procedure to record a repeatable baseline of the coordinator's CPU, memory, database size and
command latency. It is documentation only: it uses the existing `conveyor status` and `conveyor board`
commands, with no extra flag, and standard Linux tools.

**Where to run it.** Use production only together with the coordinator operator, or else a
representative pre-merge environment with equivalent load and historical data. Publish only sanitized
results: no hostnames, paths, account names, item titles, addresses or tokens. Use placeholders.

**1. Record the conditions first.** The record must contain:

- **Revision:** the version and commit printed by `conveyor status`.
- **Sampling window:** start time, end time and duration (at least 30 minutes under normal load).
- **Workload and concurrency:** items in flight, and the runner limit and busy count from `conveyor status`.
- **Cleanup state:** when `conveyor cleanup` or retention last ran, and whether either was run before measuring.
- **Filesystem and database:** filesystem type and free space for the home, the database size from step 2, and its journal mode.

**2. Measure the SQLite footprint before any retention, `conveyor cleanup`, compaction or checkpoint
runs.** Take the size of `state/conveyor.sqlite` under the home, of `state/conveyor.sqlite-wal`, and
of `state/conveyor.sqlite-shm` if you report it separately, each in bytes (`stat -c %s`). Report each
file and their explicit sum in bytes. Do not run any cleanup before this is recorded.

**3. Identify the coordinator process.** Read the `pid` that `conveyor status` prints. Measure that
process alone. Its child processes (agent runs, git, test commands) are measured separately or
excluded: take `utime` and `stime` (fields 14 and 15) from `/proc/<pid>/stat` and never add `cutime`
or `cstime`, which are cumulative child times. Read resident memory from `VmRSS` in
`/proc/<pid>/status`. `pidstat -p <pid>` is an equivalent source.

**4. Collect over the window.**

- Sample resident memory every 10 seconds for the whole window and keep the series with its timestamps.
- Sample `utime` + `stime` every 10 seconds and report CPU seconds per wall-clock minute over the interval.
- Capture a CPU profile of the coordinator process only, for example with `perf record -p <pid> -g`
  (or the runtime's own profiler), and report the largest consumers ranked by share of coordinator CPU time.

**5. Measure latency end to end.** Latency is measured end to end through the running service's
`run/control.sock`, by timing the real CLI invocation, not by calling internal functions. Run
`conveyor status` 30 times and `conveyor board` 30 times, the same count for both, one after another
while the workload runs. Report the median and the p95 of each in milliseconds, with the sample
count and the number of items on the board. Compute p95 by nearest-rank: sort the 30 samples and take
the value at rank ceil(0.95 × 30) = 29.

### Verifying performance under sustained load

Use this to compare the coordinator against the recorded baseline after a change, over a long run. It
reuses the baseline's tools and adds no flag.

**Environment.** Run it in a representative pre-merge or staging environment. Use the operator when
production access is necessary. Use the same workload mix, job placement, concurrency, sample count and
collection method as the baseline, and record every operational difference that could confound the
comparison (revision, hardware, runner limit, dashboards open, cleanup state, database size).

**Run.** After warm-up, run for 24 hours with routine tick work, dashboard use and items completing over
time.

- **CPU:** sample `utime` + `stime` of the coordinator process (steps 3 and 4 above) at least hourly.
  Coordinator CPU time per wall-clock minute is the delta of `utime` + `stime`, in seconds, divided by
  the elapsed minutes. Report baseline and new values for the matched load.
- **RSS:** sample `VmRSS` at least hourly. Compare the median of the final six hours with the median of
  the initial six hours after warm-up. A rise above 10 percent is sustained growth: report it as such,
  not as a pass. Show the hourly samples (at least 24).
- **SQLite footprint:** run `conveyor cleanup`, then space reclamation as in
  [Compacting the database](#compacting-the-database). Report the footprint in bytes after both: the
  database file plus its `-wal` and `-shm` files, stating which are included.
- **Latency:** time `conveyor status`, `conveyor board` and `conveyor board --all` end to end, with the
  same sample count and collection method as the baseline. Report the median and p95 of each, with the
  sample count.
- **Bounded item cache:** the run alone does not show that finishing items leaves the coordinator's
  retained finished-item records bounded. The independent proof is the regression test
  `tests/app/finished-items-bounded.test.ts`; run it with `bun test tests/app/finished-items-bounded.test.ts`.

Post the comparison, sanitized as above, on #956. Use placeholders such as `example.com` and
`owner/my-app`.

## Logs and disk use

- **Service logs:** startup, shutdown, configuration problems, scheduling, and provider and
  infrastructure errors. They go to the journal (`journalctl -u conveyor`) and to
  `~/.conveyor/logs/conveyor.log`, rotated by `settings.logging`. Records carry the repository, item,
  stage and run they concern. Credentials and tokens are redacted.
- **Run history:** agent transcripts, tool calls and checks. It is stored in the database and per-run
  artifacts, and shown by `conveyor item logs`. Events and artifacts outside a run's private `home`
  directory are pruned by `settings.retention` or `conveyor cleanup`, and only for items that are
  closed or done (an item that lost its Conveyor labels is purged, rows and all). Every terminal run's private home is reclaimed independently of those
  settings, including for open, parked and stopped items; recorded results and run history remain.
- `conveyor status` shows the disk use of state, logs, artifacts, worktrees and backups as last measured
  by the running service in the background (at most every five minutes). A directory with no figure,
  or any directory while the service is stopped or has not finished its first measurement, shows as
  `unavailable`; status itself never walks the directories.
- Deleting rows (`conveyor cleanup`, retention) makes database pages reusable but does not shrink
  `~/.conveyor/state/conveyor.sqlite`; see [Compacting the database](#compacting-the-database).

## Compacting the database

`conveyor db vacuum` rewrites the SQLite file without its free pages and returns the space to the
disk. It is offline maintenance: it refuses (exit code 5, "the service must be stopped") while the
service runs or is still starting, and never takes a full vacuum under a running service. It prunes and
migrates nothing and does not depend on `settings.retention`; it works on any existing installation,
whatever the retention configuration, and is the step that returns the space after `conveyor cleanup`
or retention has deleted rows.

1. Stop the service: `sudo conveyor service stop --drain` (waits for running work first).
2. Back up: copy `~/.conveyor/state/conveyor.sqlite` (and its `-wal` file, if present) somewhere safe;
   `conveyor upgrade` also keeps backups in `~/.conveyor/backups/`.
3. Check free disk space: compaction needs free space of roughly twice the database's current size (the compacted
   copy goes through the `-wal` file) on the disk holding the database, plus a temporary copy of the
   compacted data in the temp directory (`TMPDIR`, which can point to a roomier disk). Worst case is
   about three times the database size in total (`conveyor status` shows the sizes).
4. Run `conveyor db vacuum`. It prints the size before and after and verifies SQLite's integrity check.
   If the database is missing, at another schema, corrupt or in use by another process it fails and
   leaves the file as it was; restore from the backup if it reports a failed integrity check.
5. Start the service again: `sudo conveyor service start`.

## Troubleshooting

- `conveyor doctor` first: it names each missing prerequisite with its fix.
- `conveyor item show <item>` explains why an item stopped, is waiting on dependencies, or is
  queued for capacity, and what can be done. Service-level failures (provider outages, crashes)
  appear in `conveyor logs --level warn`.
- `conveyor status` lists an item under `Awaiting source` (and the dashboard under **Needs you**):
  Conveyor moved it to that stage more than 15 minutes ago, and the source still does not show the
  stage. The item looks active and holds its slot. Compare the issue's stage label on GitHub with the
  stage in the list, and look for failed requests in `conveyor logs --level warn`. `--json` carries the
  list as `service.awaitingSource`, each entry with `item`, `title`, `stage` and `since`.
- An agent says an MCP server (for example the Serena code index) was unavailable: Conveyor starts every
  configured MCP server once at the start of the run and records a failure as an `mcp.failure` event in the
  run's technical log (server name, exit status, stderr tail), with one Conveyor note in the item's
  conversation. `conveyor doctor` makes the same check ahead of time, in a container of the run's image.
- An agent's command or a script fails because a variable or tool is missing (a token, `SSH_AUTH_SOCK`,
  a deploy setting, or a program found through a variable): runs get only the variables their
  configuration lists, never the service's whole environment. List the variable in the
  `settings.environment` of the level that needs it (an empty value takes the service's), and check
  that `PATH` in the root default reaches the tool. A harness login variable such as
  `ANTHROPIC_API_KEY` goes in the harness entry's `settings.environment`. See
  [Settings and run environments](configuration.md#settings-and-run-environments).
- The service does not start: check `conveyor service status` and `journalctl -u conveyor -n 100`.
  "another Conveyor is already running for this home" means a second instance (for example a
  foreground `serve`) holds the control socket.
- "the database schema (N) is newer than this Conveyor supports" means a newer release migrated the
  database: upgrade again, or `conveyor rollback --restore-backup`.
- `conveyor admin reset-password <user>` sets a dashboard password from the command line and signs
  out that account's sessions. It works with the service stopped too.
- `conveyor diagnostics export` writes a tarball for a bug report: version, doctor, the redacted
  configuration, status and service logs. It never includes the database or credentials, and its
  manifest lists what each file holds (it may contain issue titles, repository details and stop
  reasons). Review it before sharing.

## Upgrades and rollback

```sh
conveyor upgrade --version v0.4.1     # sudo works too
```

The steps:

1. Download the release and verify its checksum.
2. Install it beside the current one.
3. Validate your configuration with it; nothing switches if that fails.
4. Ask the service to stop admitting work and wait for running work (`--drain-timeout`, default 30m;
   on timeout the upgrade is cancelled and work resumes).
5. Back up the database and session secret to `~/.conveyor/backups/`.
6. Point `<prefix>/current` at the new release and restart.
7. Wait until the new release reports ready.

It never changes your configuration or credentials. With the service stopped, `upgrade` backs up and
switches directly.

A release that starts the Operator and stop-explanation runs, function gates, legacy agent stages and verifier checks, and base tests in containers needs `settings.containerRuntime` in the root settings and an image before you upgrade: validating the configuration (step 3) fails and nothing switches until `conveyor config check` names no run without them. Those runs no longer start anywhere else, and `bwrap` is no longer needed: you may uninstall it.

### Automatic upgrades (opt in)

Nothing upgrades on its own until you turn it on:

```sh
sudo conveyor service auto-upgrade install [--every 15m] [--drain-timeout 2h]
conveyor service auto-upgrade status
sudo conveyor service auto-upgrade uninstall   # turn it off
```

`install` adds a systemd timer (`<unit>-auto-upgrade.timer`) that checks every `--every` (default
15m, plus up to a minute of random delay). Each check runs
`conveyor upgrade --latest --if-newer --no-wait` as the service's account: when a newer release
exists it goes through the steps above, waiting up to `--drain-timeout` (default 2h) for running
work, and otherwise does nothing. It follows every release, minor ones included, not only patches.
If the new release cannot load your configuration, the switch stops and the current release keeps
running. `conveyor status` and `conveyor doctor` show `Auto-upgrade: on (every 15m, last checked …)`
or `off`. `uninstall` removes the timer and keeps the installed releases. It needs systemd.

```sh
conveyor rollback                     # back to the release the last upgrade replaced
conveyor rollback --restore-backup    # also restore the database saved before that upgrade
```

If the newer release migrated the database, plain `rollback` refuses: the older release cannot run
on the newer schema. `--restore-backup` restores the pre-upgrade backup, which loses what was
recorded since the upgrade. The newest two backups are kept: each is as large as the database, and `rollback` only needs the latest upgrade's.

**Conveyor delivering itself.** A deploy stage that upgrades the running Conveyor must not wait for
the drain, because the drain would wait for that very stage. Its script runs
`conveyor upgrade --version <tag> --no-wait`. That returns once the service has scheduled the
upgrade, so the stage completes and the engine records the boundary. The service switches when
nothing runs, and after the restart the item continues at its next stage (for example `verify`).
For this, the install prefix must belong to the service account, which `service install` already
requires.

## Other machines

Other machines can join an installation as workers: see [workers.md](workers.md).

## Running several instances

Several Conveyors can run on one machine, each completely separate. An instance is its own home:
configuration, database, logs, worktrees, artifacts, backups and control socket all live under it.
Give each instance:

| Per instance | How |
| --- | --- |
| A home | `--home <dir>` or `CONVEYOR_HOME` |
| A dashboard port, and public URL if any | `web.listen` and `web.publicUrl` in its `conveyor.yaml` |
| A systemd unit | `service install --unit <name>`, and `--unit <name>` on the other `service` commands |
| An install prefix, to upgrade it on its own | `install.sh --prefix <dir> --bin-dir <dir>` |
| Optionally, its own Unix account | separate `gh`, Codex and Claude sign-ins and quotas |

Two rules matter:

- **A repository belongs to exactly one instance.** Two instances managing the same repository act
  on the same issues, labels and branches.
- **`upgrade` switches `<prefix>/current` for every instance that shares that prefix.** Give each
  instance its own prefix, or upgrade all instances of a shared prefix together.

A second instance `b` beside the first, under the same account:

```sh
sh install.sh --version v0.4.1 --prefix ~/.local/share/conveyor-b --bin-dir ~/.local/bin-b
alias conveyor-b="$HOME/.local/bin-b/conveyor --home $HOME/.conveyor-b"
conveyor-b init                       # then set web.listen to another port, e.g. 127.0.0.1:7789
conveyor-b doctor
sudo ~/.local/bin-b/conveyor service install --unit conveyor-b --account "$USER" --home ~/.conveyor-b --path "$PATH"
sudo ~/.local/bin-b/conveyor service start --unit conveyor-b
conveyor-b status
```

For the lifecycle commands, name the unit and home together. For example, a shell that does not use
the alias can safely restart the second instance with:

```sh
CONVEYOR_HOME=~/.conveyor-b conveyor service restart --unit conveyor-b --drain
```

`--home` takes precedence over `CONVEYOR_HOME`. Without either, lifecycle commands use the selected
unit's recorded home; without `--unit`, they select `conveyor.service`. A mismatched explicit home
is refused rather than acting on another instance.

## Moving an existing installation

A source checkout run with `bun run src/cli.ts serve --config <directory>` moves to a release as
described in [migration.md](migration.md#moving-to-a-release-installation).
