---
section: Changed
breaking: true
---

An agent run whose root, repository or native stage sets `settings.image` now starts its harness (Claude Code, Codex or pi) in a container from the most specific of those images, started by `settings.containerRuntime`, instead of in Bubblewrap. Before, agent runs ignored `settings.image`. The working folder is `/workspace`, the harness, the Conveyor MCP command and the configured MCP server commands are mounted read-only from the host, and the container reaches its MCP servers, the credential relay and the proxies through a run network holder. Any failure to prepare the image, set up the network or start the container is an infrastructure error retried under `settings.retries`; the run never falls back to Bubblewrap or the host. A run without an effective image keeps the Bubblewrap launch.

What operators must do: an image set at the root or a repository now applies to agent runs too, so it must provide the libraries and tools the host harness needs (glibc, Bash, Node for pi), or be scoped to the script steps that need it with a native stage's `settings.image`. A pi agent, or a Codex login of an unsupported shape, cannot run in a container (the container never holds a real credential), and a linked worktree's Git access is limited to its own metadata, objects, refs and logs. See `docs/configuration.md`.
