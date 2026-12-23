---
section: Fixed
---

A worker that cannot stop a job no longer retries for ever and keeps its slot. After 2 minutes it gives the job up, logs it once and the coordinator records the lease as lost, so the slot is free again; the same job does not start anywhere until the worker restarts. A container removal that never answers counts as done when the engine says the container is gone, and a failed network cleanup is retried afresh. The failure is logged at most once a minute per job. Workers and the coordinator must run the same release (worker protocol 5).
