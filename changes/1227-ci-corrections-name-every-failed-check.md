---
section: Changed
---

The CI gate now waits until every check of a head has finished before it sends an item back for failed CI, and the correction names every failed check with its link and failing tests, so a summary check such as `CI gate` is never the only one named. A failure counts as repeated only when an earlier correction named that check or test and a new head was pushed after it; the stop for a repeat lists every failed check of the head and says which repeated. A stopped item's wait for the owner is shown apart from its stage time on the dashboard and in `conveyor item show`.
