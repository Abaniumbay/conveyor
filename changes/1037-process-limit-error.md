---
section: Changed
---

A run or script step on a worker whose container reached its process limit and then failed now says so: its error reads, for example, "Claude Code exited with code 139 because its container reached its process limit of 2048 processes and threads". The worker reads the container's own count of rejected forks (`pids.events`) while the run lives; a run that succeeded, and a run whose container never reached the limit, keep their errors.
