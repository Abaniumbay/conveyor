---
section: Fixed
---

Children created by work breakdown are enrolled in the queue at once and start planning as soon as a slot is free, instead of waiting for `settings.reconcileInterval` or a webhook. `docs/configuration.md` now explains what holds a child without blockers at planning.
