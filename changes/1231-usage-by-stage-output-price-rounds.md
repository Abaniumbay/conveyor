---
section: Changed
---

A Claude Code run now records the output tokens and the cost of its final event, so the output count is no longer a partial sum; a run that ended without a final event keeps the sum of its messages and is marked as incomplete, and so are the runs recorded before this. Every dollar amount of runs says it is an estimate at API prices, not what a subscription pays, and a total with unpriced runs says it is incomplete. The Delivery tab's "Time and usage by stage" says that it covers all rounds and lists each round of a stage the item entered more than once, with what sent it back.
