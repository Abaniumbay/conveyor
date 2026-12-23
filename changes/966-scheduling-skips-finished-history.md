---
section: Changed
---

A scheduling pass and the routine reconcile no longer read every finished item from the database: they look up live work by index, so their cost stays flat as closed history grows. A reopened old issue is still picked up, and an item whose issue is closed but still has a post-merge step still runs.
