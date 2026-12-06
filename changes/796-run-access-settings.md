---
section: Added
---

`settings.writableRoots`, `settings.toolchainPaths` and `settings.httpsHosts` are accepted at the root, in a repository, in a native stage, in a harness entry and on an agent. A run gets the union of those levels, each entry once. `agents.<id>.writableRoots`, `repositories.<id>.agentToolchainPaths.paths` and `repositories.<id>.agentEgress.httpsHosts` still work as the deprecated names of the `settings` keys, with a warning when the configuration loads. The packaged agents now use `settings.writableRoots`.
