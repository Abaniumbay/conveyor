---
section: Added
---

A worker can run beside the coordinator under its own account: `docs/workers.md` has the setup, which connects directly to `workers.listen` without the reverse proxy. `conveyor worker install` refuses the account the coordinator runs as. `conveyor doctor` on a coordinator with a `workers` endpoint fails until a worker of its own machine is connected, and `conveyor worker doctor` on that machine fails when the worker's account can read the coordinator's Conveyor home. A worker now reports a hash of its machine's id in its handshake (an optional fact, so workers of the previous release still connect); it feeds that check only.
