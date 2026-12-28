---
section: Fixed
---

A worker no longer stays on the old release after a workspace check whose network container could not be removed: the engine client left behind is ended, so the worker can restart into the new release.
