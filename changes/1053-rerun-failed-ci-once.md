---
section: Changed
breaking: false
---

When required CI fails and the item comes back to the `ci.passed` gate on the same head with the same failures still current, Conveyor now reruns each failed check once and waits, instead of returning the item again. A rerun that passes lets the item move on and records a `ci.flakyFailure` event naming the checks that first failed. A check that fails again stops the item for `needs-intervention` with links to the original and the rerun; a check the provider cannot rerun, or whose rerun it rejects, stops the item `blocked`. A new head works as before. The first visit that sees a failure still follows the gate's configured route and requests no rerun.
