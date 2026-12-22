---
section: Changed
---

Dependents start as soon as their blockers pass the merge stage, instead of waiting for deploy, verify and cleanup. A change to a blocker's stage or state now reconsiders held dependents and wakes a parked `dependencies` gate at once, without waiting for the reconcile timer.
