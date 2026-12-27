# Release testing on staging

A release goes out only when every scenario below passes on a staging installation. Unit tests and CI have passed
for releases that did not work for real: a workspace check that no real worker could pass, an operator that could
not reach its tools, a failed check that sent an item round five times. Only a real run shows these.

Staging is a second installation with its own home, port, workers and a throwaway sample repository. It never
points at a repository a production installation manages. The scenarios test Conveyor itself, not any project's
tool chain: the sample repository is small and needs only what the agent image holds.

## The gate

`scripts/staging-gate.ts` runs scenarios 1 (inside every item), 2 to 5 and the settings check on the commit staging
runs, and records the result as the `staging-gate` commit status. The Start release and Tag release workflows
refuse a commit without a pass. Run it on the coordinator, from staging's checkout:

```sh
bun run scripts/staging-gate.ts --conveyor <staging executable> --home <staging home> \
  --sample <owner/sample> --repository <configured id> --source <owner/conveyor> \
  --worker-commit-file <file the worker writes its commit to> --settings-home <production home, or a copy>
```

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

## 4. Scenarios

Each is an issue with the `conveyor` label in the sample repository. Read the result in the dashboard's item panel
and in `conveyor item show`. "Shows" means the words are in **Why**, not only under the technical reason.

| # | Scenario | Start it with | It passes when |
|---|---|---|---|
| 1 | Bash, Node and Python checks | any item | the probe step succeeds |
| 2 | A command is not in the image | title `[probe:missing] ...` | it stops after one attempt and shows `command not found` and exit 127; Pause is recommended |
| 3 | A script fails | title `[probe:fail] ...` | it stops after one attempt and shows exit code 4 and both lines the script wrote |
| 4 | An ordinary item | a small feature the sample does **not** have yet | it is merged and done with no stop |
| 5 | CI fails | a small new feature, with the `ci-fail` label as well as `conveyor` | it goes back to the builder once; with no new commit it stops at once, shows the `ERROR:` line, and the CI run has one attempt |
| 6 | The Operator | `web.steering` set, `recovery.enabled: true` | each stop is reviewed; it hands over with reason and options, and clears a stop whose cause is gone |

Not scripted yet; run them by hand and add them here: the image or container cannot start; a deploy script fails;
the review limit is reached; an agent stops and offers options; the agent finds nothing to change.

Scenario 6's second half (clearing a stop) has no reliable trigger yet.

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
