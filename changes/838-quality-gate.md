---
section: Added
---

`change.qualityPassed` is a new native gate check for repositories that set `ci.quality`. It waits until the current head's CI has registered and settled (an advisory CI need not be green), reads the head-bound quality report and fails with feedback when the report is missing, ambiguous or unusable, or when a check failed: each failed check is listed by id, title and summary, with up to 20 violations as `file:line message` (or `file message`). A head that moves while the report is read is re-evaluated, and a provider outage is retried as an infrastructure error. Add it to a custom gate. The check creates no quality record of its own; its outcome, including the failure feedback, is kept through the ordinary gate result path.
