---
section: Fixed
---

- **A stop that arrives while an agent starts always reaches it.** The sandbox helper could end first and leave the command it had just started running, on setups without a process namespace.
