---
section: Changed
breaking: true
---

A script step that exits with its own error (1 to 127) stops the item at once and shows what the script wrote, instead of being retried as an infrastructure fault. A process ended by a signal is still retried. A script that wants another attempt exits 75 or returns `transient: true`. Exit 126 and 127 with no output are no longer reported only as a container that could not start: the message says a command may be missing and shows the output.

A failed CI check is no longer rerun by default: `ci.flaky.maxReruns` now defaults to `0`. Set it to `1` to keep one automatic rerun. Repair items for flaky tests are still filed.
