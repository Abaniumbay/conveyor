---
section: Added
---

Claude Code agents can opt in to subagents with `settings.subagents: true`, set on the agent or on its harness entry (the agent's value wins). It is off by default. It adds Claude Code's `Agent` tool; subagents get only the run's own tools, sandbox, network rules and MCP servers, so a read-only agent's subagents cannot edit. Their tokens count in the run's usage and cost. `config check` now names an unknown key in Claude Code `settings` as unknown, and refuses a non-boolean `subagents`.
