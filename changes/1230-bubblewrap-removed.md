---
section: Changed
breaking: true
---

Bubblewrap is removed: containers are the only isolation. `bwrap` is no longer needed and may be uninstalled. `conveyor doctor` no longer checks it, and starts each MCP server of a repository in a container of the image of the run that uses it, through the root `settings.containerRuntime`, with that run's mounts and network policy; without a container runtime or an image it reports the server as not checked, naming the setting, and never starts it on the host. An agent run or a sandboxed script step without a container fails as a configuration error before anything starts, and `sandbox: false` steps still run on the host. The agent egress check script (`scripts/check-agent-egress.ts`) runs its probes in a container too and needs `settings.containerRuntime` and an image. See docs/operations.md and docs/configuration.md.
