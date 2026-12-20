---
section: Added
---

Agents can run on workers. A native stage (or a repository, or the root) with `settings.image` and `settings.placement: remote` or `prefer-remote` now sends its Claude Code and Codex runs to a worker, which needs the harness installed but no login: model requests and Conveyor's tools go through the coordinator, so no credential leaves it. Commits, uncommitted files and the session come back, and the next run can be on another machine. pi agents keep running on this machine. `settings.resources` now also limits the container of an agent run, on this machine too. `conveyor config check` names every agent that could never run where it is placed. See [docs/workers.md](docs/workers.md#run-an-agent-on-a-worker).
