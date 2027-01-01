---
section: Fixed
---

In a repository without a managed webhook, the CI gate no longer waits for checks that have long since passed: a check listing read before GitHub had created the runs of a requested or rerun check is read again at the next poll, and a finished listing of a polled repository is kept for no longer than `settings.githubCache.runningChecks`. Repositories with a webhook are unchanged.
