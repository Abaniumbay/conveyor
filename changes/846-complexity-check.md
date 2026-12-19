---
section: Added
---

The quality report has a `complexity` check: a TypeScript function that a change adds or touches fails when it exceeds the cyclomatic complexity, function length or parameter limit, unless it was already over that limit on the base branch and did not get worse. It measures with lizard, pinned in `quality/requirements.txt` and installed by the Check workflow; a missing or different lizard fails the check.
