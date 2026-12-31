---
section: Fixed
---

The CI gate no longer waits up to an hour after a failed check before sending the item back. It read whether the check's workflow run was still going from a copy of GitHub's workflow-run list that was kept for an hour and never refreshed. Now a `workflow_run` or `check_suite` delivery refreshes that commit's list, and a list with a run still going is read again after `githubCache.runningChecks` (15 minutes by default).
