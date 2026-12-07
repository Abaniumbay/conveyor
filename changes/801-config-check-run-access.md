---
section: Changed
---

`config check` now prints, for each repository, stage and agent, the writable roots, toolchain paths and HTTPS hosts that run resolves (`none` when empty; read-only agents print no writable roots). For a repository without `agentEgress` that resolves HTTPS hosts, it states that the hosts have no effect.
