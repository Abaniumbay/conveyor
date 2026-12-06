---
section: Added
---

`settings.mcpServers` is accepted at the root, in a repository, in a native stage, in a harness entry and on an agent. A run starts the servers resolved through those levels in that order: the last level naming a server wins, a level that sets some fields of a server changes just those, and `false` removes it (a later level can define it again). A partial definition no level defines fully is a configuration error. `agents.<id>.mcpServers` still works as the deprecated name of `agents.<id>.settings.mcpServers`, with a warning; setting both is an error.
