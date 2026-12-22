---
section: Added
---

`change.baseTestsRun` runs an item's linked criterion tests once against the base branch's production code, in a confined scratch copy, and records every JUnit case for the change head. A repository enables it with `settings.baseTests`; without it the record says the base run is not configured.
