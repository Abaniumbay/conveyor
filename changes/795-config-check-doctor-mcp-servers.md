---
section: Changed
---

`conveyor config check` lists the MCP servers each stage's agent starts, per repository. `conveyor doctor` probes each resolved MCP server once per repository that uses it, with that repository's definition and the sandbox of the run that starts it, and names the repository and the server in a failure; its checks are now named `mcp <repository>/<server>`.
