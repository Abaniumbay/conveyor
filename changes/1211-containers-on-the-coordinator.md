---
section: Changed
breaking: true
---

Runs on the coordinator now start in containers instead of Bubblewrap: the Operator and stop-explanation runs, function gates, legacy agent stages and verifier checks, and the base tests of a change. Before you upgrade, set `settings.containerRuntime` (`{ engine: docker }` or `{ engine: podman }`) in the root settings and an image (`settings.image`, at the root for the Operator). A run without either fails as an infrastructure error and no longer falls back to Bubblewrap or the host; `conveyor config check` and `conveyor doctor` name the runs that need them. A function gate runs with no network and no environment, and one that runs past its limit has its container removed by name. See docs/workers.md, docs/configuration.md and docs/operations.md.
