---
section: Fixed
---
A CI failure that repeats in a project tested with Node's test runner is recognized as a repeat even when tests were added meanwhile: its passing tests no longer count as part of the failure, so the item stops after one return instead of going back until the return limit. When the Operator's recovery resumes an item because its checks turned green (for example after the Operator asked for a rerun), the reports count the stop as cleared by the Operator instead of **Not recorded**.
