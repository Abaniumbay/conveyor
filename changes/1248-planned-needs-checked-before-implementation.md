---
section: Added
---

The test plan can now record the commands and network hosts the implementation needs beyond the repository. Before the item enters implementation, the new planning gate `item.needsAvailable` checks them in the environment the implementation agents run in. A missing need stops the item once in planning, naming the setting that would provide it (`settings.agentImage` for a command, `settings.httpsHosts` for a host). A check that cannot run waits and is tried again. Installations with their own `stages.yaml` add the gate to their planning exit gate to use it.
