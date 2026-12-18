---
section: Added
---

New opt-in exit-gate check `change.protectedPathsApproved` holds a change for a superuser's approval when its current head touches a protected path. Configure it in the review stage with `with: { paths: [...] }` (glob patterns relative to the repository root); a repository can replace the list through `overrides.stages.review.exit-gate.<id>.with.paths`. The approval applies only to the head it was shown for, a new head that still touches a protected path waits for its own approval, and a changed-path list the code host cannot confirm as complete is retried as an infrastructure problem. The `gate.approve` command takes an optional `headSha`, and the board's approval form sends it. Existing configured, entry and board approvals are unchanged, and no packaged stage uses the check.
