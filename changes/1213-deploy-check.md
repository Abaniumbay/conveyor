---
section: Added
---

A verify stage can wait for the merged change to be deployed without a script: the new exit-gate check `deploy.deployed` passes when a deploy workflow (`with.workflow`, such as `cd.yml`) or a commit status (`with.status`, such as `deploy/production`) succeeded on the merge commit or on a later commit that contains it, optionally rerunning the failed jobs (`with.reruns`). It needs no `sandbox: false`, holds no runner while it waits, and shows the deployed commit and a link in the item's history.
