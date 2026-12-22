---
section: Added
---

An MCP server's settings take `writableFolders`, folders of the worktree it may write in every run, also when the agent's worktree is read-only (Serena: `[.serena/cache, .serena/memories]`). Only those folders become writable; their contents are excluded from Git and from the change, and on a worker they are dropped with the job. A read-only agent still needs the server's `readOnlyTools`.
