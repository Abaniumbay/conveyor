---
section: Removed
breaking: true
---

`repositories.<id>.agentEgress.localServices` is removed: a configuration that still sets it, even to an empty list, no longer loads, and the error names the key's path and points to the repository's `services`. Declare the test databases and other services a run needs as repository `services` (each run starts its own, on `127.0.0.1` in its pod) and run `conveyor config migrate`, which removes the key and names each removed path, before you upgrade. The `check-agent-egress` operator script no longer probes services.
