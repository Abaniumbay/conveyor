---
section: Fixed
---

A child created past the dependency check, as `childrenStartAt: next` does, now waits for its blockers at every stage when `item.dependenciesMet` is configured with `after`. Before, such a child could be planned and implemented before its blockers had merged. After the upgrade, a child already at a later stage with an unmet blocker is held until the blocker passes the `after` stage, closes or is done. An item that did pass the check is still not stopped when a blocker is sent back.
