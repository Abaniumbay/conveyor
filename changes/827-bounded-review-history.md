---
section: Changed
breaking: true
---

The stage context no longer carries closed review history. `change.load` keeps open findings and open review threads (unresolved, or resolved with a new unanswered counted comment) in full and reports closed findings and settled threads only as counts (`closedFindings`, `settledThreads`), so the context stays bounded however many review rounds an item goes through; SQLite and `change.listFindings` still hold the full history. A context that is still over `settings.history.contextSummaryBytes` after compaction now stops the item as `error` on the first failed save, with a reason that names the largest context key, instead of being retried with backoff. To upgrade, read closed findings through `change.listFindings`, and raise `settings.history.contextSummaryBytes` if an item stops with a context-size reason.
