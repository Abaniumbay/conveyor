---
section: Removed
breaking: true
---

`settings.placement` is removed at every level: a configuration that still sets it no longer loads, and the error names the path and says every run now goes to a worker. Every agent run and every sandboxed `script.run` step now goes to a connected worker and never starts in a container or Bubblewrap on the coordinator; while no worker fits, the step waits. Before you upgrade, run `conveyor config migrate` (it removes each `placement` and names its path), set `settings.image` where a sandboxed script step or an agent step has none (root, repository, stage or step; a missing image is now a configuration error), and keep at least one worker connected. `settings.toolchainPaths`, script `settings.writableRoots` and MCP servers with `toolchainPaths` on such steps are now configuration errors. Steps with `sandbox: false`, check scripts and legacy script stages still run on the coordinator.
