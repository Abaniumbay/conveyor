---
section: Added
---

An agent run whose root, repository or native stage sets `settings.image` now starts its harness (Claude Code, Codex or pi) in a container from the most specific of those images, started by `settings.containerRuntime`, instead of in Bubblewrap. The working folder is `/workspace`, the harness, the Conveyor MCP command and the configured MCP server commands are mounted read-only from the host, and the container reaches its MCP servers, the credential relay and the proxies through a run network holder. Any failure to prepare the image, set up the network or start the container is an infrastructure error retried under `settings.retries`; the run never falls back to Bubblewrap or the host. A run without an effective image keeps the Bubblewrap launch. See `docs/configuration.md`.
