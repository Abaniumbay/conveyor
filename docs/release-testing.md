# Release testing on staging

A release goes out only when every scenario below passes on a staging installation. Unit tests and CI have passed
for releases that did not work for real: a workspace check that no real worker could pass, an operator that could
not reach its tools, a failed check that sent an item round five times. Only a real run shows these.

Staging is a second installation with its own home, port, workers and a throwaway sample repository. It never
points at a repository a production installation manages. The scenarios test Conveyor itself, not any project's
tool chain: the sample repository is small and needs only what the agent image holds.

## The gate

`scripts/staging-gate.ts` runs scenarios 1 (inside every item), 2 to 10 and the settings check on the commit staging
runs, and records the result as the `staging-gate` commit status. The Start release and Tag release workflows
refuse a commit without a pass. Run it on the coordinator, from staging's checkout:

```sh
export STAGING_GATE_DASHBOARD_PASSWORD=<password of the dashboard account>
bun run scripts/staging-gate.ts --conveyor <staging executable> --home <staging home> \
  --sample <owner/sample> --repository <configured id> --source <owner/conveyor> \
  --worker-commit-file <file the worker writes its commit to> --settings-home <production home, or a copy> \
  --dashboard https://conveyor.example.com --dashboard-user <dashboard account> \
  --container-sample <owner/sample-container> --container-repository <configured id of that repository>
```

The gate also reads the dashboard, the page a person reads. It signs in to staging's dashboard with
`--dashboard-user` and the password in the variable `STAGING_GATE_DASHBOARD_PASSWORD` (never a command-line option),
using Chromium, and for every item that ended stopped it checks that the **Why** on the item's page is the why
Conveyor recorded, whitespace ignored. A dashboard it cannot sign in to, or an account that is not given, fails the
gate: the check is never skipped. Chromium must be installed on the coordinator (for example `bunx playwright install chromium` in staging's checkout). The same account is used to read who cleared a stop (scenario 10).

A failure is read in its output and on the items themselves. There is no way to release past it: fix the cause, or
fix the scenario if it is the scenario that is wrong.

## 1. Before any scenario

1. **Staging runs the code under test.** `conveyor status` on staging shows the commit you mean to release. Do not
   trust an updater's log: staging once ran a build a week old while its updater reported success.
2. **Every staging worker runs the same build.** A worker downloads the *release* that matches the coordinator's
   version number, so unreleased code must be built (`bun run scripts/build.ts --target linux-<arch>`) and put on
   each worker by hand. Much of a job runs on the worker.
3. **The new build accepts the old settings:** `conveyor config check` with the new executable against staging's
   home. This is the upgrade test. A rejected setting here is a breaking change that needs a changelog note.
4. **`conveyor doctor` is healthy** for the sample repository's environment.

## 2. Sample repository

Any small project with a CI workflow on pull requests. Add a `ci-fail` label to the repository and one step that
fails when the pull request's issue carries it. Do not trigger on a title or a file: the agents rename titles and
edit files.

```yaml
      - name: Staging scenario that must fail
        env:
          GH_TOKEN: ${{ github.token }}
          HEAD_REF: ${{ github.head_ref }}
        run: |
          n=$(echo "$HEAD_REF" | sed -nE 's#^conveyor/([0-9]+)-.*#\1#p')
          if [ -n "$n" ] && gh api "repos/$GITHUB_REPOSITORY/issues/$n/labels" --jq '.[].name' | grep -qx ci-fail; then
            echo "ERROR: staging scenario: expected greeting hello, got bye"
            exit 1
          fi
```

The sample's CI has two more cases for the stops below. Each reads the label of the pull request's issue, the same
way as `ci-fail`. Keep them in a script file the step runs rather than inline in the workflow: Conveyor leaves out the
script GitHub echoes for a step, but a log that shows only what the cases print is easier to read in a stop reason.

```yaml
      - name: Staging scenarios that fail on purpose
        env:
          GH_TOKEN: ${{ github.token }}
          HEAD_REF: ${{ github.head_ref }}
        run: ./scripts/ci-scenarios.sh
```

```bash
#!/usr/bin/env bash
set -euo pipefail
n=$(echo "${HEAD_REF:-}" | sed -nE "s#^conveyor/([0-9]+)-.*#\1#p")
[ -n "$n" ] || exit 0
labels=$(gh api "repos/$GITHUB_REPOSITORY/issues/$n/labels" --jq ".[].name")
if echo "$labels" | grep -qx review-limit; then
  # A different line on every push: each failure is a new one, so only the return limit stops the item.
  echo "ERROR: staging scenario: round $GITHUB_RUN_NUMBER"
  exit 1
fi
if echo "$labels" | grep -qx operator-clears-stop; then
  # It fails until a run of the branch was run again, not on the first attempt of each run: the branch is brought
  # up to date when other items merge, and each update starts a new run.
  reran=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs?branch=$HEAD_REF" --jq '[.workflow_runs[] | select(.run_attempt > 1)] | length')
  if [ "$GITHUB_RUN_ATTEMPT" = 1 ] && [ "$reran" = 0 ]; then
    echo "ERROR: staging scenario: this check fails once"
    exit 1
  fi
fi
```

The round is the run number, not the run id: Conveyor reads a long number such as a run id as a commit id when it
compares two failures, so every round would look the same.

Add the labels `deploy-fail`, `review-limit` and `operator-clears-stop` to the sample as well.

## 3. Staging-only script step

Add two actions at the start of the first stage in staging's pipeline. A script step needs a working copy, which
the first stage does not otherwise have.

```yaml
      actions:
        - id: probeWorkspace
          task: workspace.ensure
        - id: probe
          task: script.run
          with: { script: ./stages/probe.sh, interpreter: [], recovery: replay-safe }
```

`stages/probe.sh`, executable:

```bash
#!/usr/bin/env bash
# Staging only: an item's title picks how this step behaves.
request=$(cat)
case "$request" in
  *"[probe:missing]"*) echo "preparing the check" >&2; definitely-not-installed --version || exit $? ;;
  *"[probe:fail]"*)    echo "checking config" >&2; echo "ERROR: config.json line 3: unexpected token '}'" >&2; exit 4 ;;
esac
node -e '' || exit 1
python3 -c 'pass' || exit 1
echo '{"version":1,"outcome":"success","summary":"Bash, Node and Python ran","reason":null,"metrics":{},"artifacts":[]}'
```

### Setup for the stops of scenarios 6 to 10

- **Container that cannot start (scenario 6).** A second throwaway sample repository, configured in staging under its
  own id and named by `--container-sample` and `--container-repository`, whose settings name an image that no registry
  holds, so the container engine itself fails to prepare it:

  ```yaml
  settings:
    image: { reference: example.com/conveyor-staging/does-not-exist:never }
  ```

  The repository's environment check (see "Environment checks" in [operations](operations.md)) finds that the engine
  cannot prepare the image, and the item waits for the environment instead of stopping. Do not imitate it with a script
  that exits with 125, 126 or 127: that is a script failing, not the engine.
- **Deploy that fails (scenario 7).** The sample's pipeline ends with a deploy stage whose script fails for an item that
  carries the `deploy-fail` label. The script reads the label from the request it gets on standard input, never from a
  title (a title is rewritten by the agents, and this step runs after them):

  ```yaml
    - id: deploy
      actions:
        - { id: deployScript, task: script.run, with: { script: ./stages/deploy.sh, interpreter: [], recovery: replay-safe } }
      exit-gate:
        - { id: deployed, task: script.succeeded, with: { run: deployScript }, onFail: { stop: needs-intervention } }
  ```

  `stages/deploy.sh`, executable:

  ```bash
  #!/usr/bin/env bash
  # Staging only: an item with the deploy-fail label cannot be deployed.
  request=$(cat)
  if echo "$request" | grep -q '"deploy-fail"'; then
    echo "ERROR: staging deploy: the target refused the release"
    exit 1
  fi
  echo '{"version":1,"outcome":"success","summary":"Deployed","reason":null,"metrics":{},"artifacts":[]}'
  ```
- **Review limit (scenario 8).** Staging's root settings carry `maxReturns: 2`. An item with the `review-limit` label gets a
  CI check that fails with a new `ERROR:` line on every push (see the CI step above), so each return fails again until
  the limit stops it. The scenario's issue text tells the builder to commit one small change to `NOTES.md` in every round,
  whatever the CI check reports: a returned item that makes no new commit stops as a CI stop, not at the return limit. This is the slowest scenario: it needs two full rounds of the agents inside the gate's
  one-hour limit. The last round's failure is the one the stop records, so its line differs from the line of every
  return before it.
- **Nothing to change (scenario 9).** No label: the item asks for `greet hello`, which the sample already has, so its
  branch has no commit of its own and no pull request can be opened. Keep that subcommand in the sample.
- **The Operator clears a stop (scenario 10).** `web.steering` is set, `recovery.enabled: true`, and the item carries the
  `operator-clears-stop` label: its CI check fails until one of the branch's runs is run again, with the `ERROR:` line of the script above.
  The cause is gone when the Operator reviews the stop, so it clears the stop and the item goes on to be merged.

## 4. Scenarios

Each is an issue with the `conveyor` label in the sample repository. Read the result in the dashboard's item panel
and in `conveyor item show`. "Shows" means the words are in **Why**, not only under the technical reason; the gate also checks the dashboard shows that same Why.

| # | Scenario | Start it with | It passes when |
|---|---|---|---|
| 1 | Bash, Node and Python checks | any item | the probe step succeeds |
| 2 | A command is not in the image | title `[probe:missing] ...` | it stops after one attempt and shows `command not found` and exit 127; Pause is recommended |
| 3 | A script fails | title `[probe:fail] ...` | it stops after one attempt and shows exit code 4 and both lines the script wrote |
| 4 | An ordinary item | a small feature the sample does **not** have yet | it is merged and done with no stop |
| 5 | CI fails | a small new feature, with the `ci-fail` label as well as `conveyor` | it goes back to the builder once; with no new commit it stops at once, the recorded stop reason shows the `ERROR:` line (the gate reads the recorded stop because the Operator's summary rewrites the why in its own words), and the CI run has one attempt |
| 6 | The container cannot start (`container-cannot-start`) | an item in the second sample repository, whose image does not exist (setup above) | it waits, never stops, and its blocker says `Waiting for the environment` and names the missing image |
| 7 | A deploy fails (`deploy-fails`) | a small new feature with the `deploy-fail` label as well as `conveyor` | it stops once at the deploy stage and shows the deploy script's line `ERROR: staging deploy: the target refused the release` |
| 8 | The review limit is reached (`review-limit`) | a small new feature with the `review-limit` label as well as `conveyor` | it stops once at the return limit, and the recorded stop reason shows the failure line of the last CI run, not of an earlier round (the gate reads the recorded stop, as the Operator's summary rewrites the why in its own words) |
| 9 | There is nothing to change (`nothing-to-change`) | an item that asks for `greet hello`, which the sample already has | it stops once, no change is merged, and it shows `nothing to open a pull request for` |
| 10 | The Operator clears a stop (`operator-clears-stop`) | the `operator-clears-stop` label as well as `conveyor`, with `web.steering` set and `recovery.enabled: true` | it stops once with the `ERROR: staging scenario: this check fails once` line in the recorded stop reason, the stop is cleared by the Operator (not a person, not Conveyor) and the item is done; every other stop is reviewed, hands over with reason and options |

Not scripted yet; run it by hand and add it here: an agent stops and offers options.

## 5. Traps

- An item that already started keeps its stage plan after a pipeline change. Open a new item.
- A title marker also reaches the agents, and they may rewrite the title. Only the probe step, which runs before
  any agent, may read one.
- Check that the sample does not already have the feature you ask for. With nothing to change, no pull request can
  be opened.
- Drain a worker too small for the images. Its last check result still shows as failed afterwards.
- An operator role may already exist in staging's agents file: a second entry with the same name stops the service
  from starting.
- When a scenario fails, fix it, redeploy the coordinator **and** the workers, and run that scenario again with a
  new item.
