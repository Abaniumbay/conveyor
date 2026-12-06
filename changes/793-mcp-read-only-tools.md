---
section: Changed
breaking: true
---

A server definition accepts `readOnlyTools`, the tools a `read-only` agent may use, at the root, in a repository, in a native stage and in a harness entry. A `read-only` agent now starts only servers that have `readOnlyTools`, limited to that list; a server without it is withheld from that agent, and `config check` warns naming the agent and the server. A `workspace-write` agent is unchanged and ignores `readOnlyTools`. Operators who gave read-only agents MCP servers through `enabledTools` must add `readOnlyTools` to those servers above agent level, or those agents will no longer get them. Setting `readOnlyTools` on an agent is an error.
