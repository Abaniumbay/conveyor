---
section: Fixed
---

While Conveyor waited for running work before an upgrade or rollback, two checks that overlapped could both cancel or both perform the same switch. The checks now run one at a time.
