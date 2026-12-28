---
section: Changed
breaking: true
---

Conveyor no longer works out which stage is the deployment and no longer records the stop cause `Deploy` itself. A stop in the stages after the merge now gets the cause it would get without the guess: `Missing evidence`, `Dependency`, the cause its gate names, or `Other`. Stops already recorded as `Deploy` keep that cause and still show in the delivery report, and a person or the Operator can still set `Deploy` by hand. Report consumers that relied on automatic `Deploy` stops should use the stage where the item stopped instead.
