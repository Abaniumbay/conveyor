---
section: Added
---

An MCP server definition accepts `toolchainPaths`, directories its command needs. They are readable read-only in the sandbox of the runs that resolve the server, and of no other run, without being listed in the repository's `agentToolchainPaths`. An entry that `agentToolchainPaths` would reject as protected is rejected with the server and path named. `config check` now warns, per repository, stage and server, when a resolved server's command is outside `/usr`, the repository's `agentToolchainPaths` and the server's own `toolchainPaths`.
