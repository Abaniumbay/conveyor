---
section: Fixed
---

An item that advanced to its next stage no longer waits indefinitely, holding its repository's in-progress slot, when the webhook delivery of its new stage label was handled too early or never arrived. In a repository whose webhook Conveyor manages, every `settings.reconcileInterval` now reads such an item from GitHub and starts its next stage, unless the item is paused. Pausing and resuming the item by hand is no longer needed.
