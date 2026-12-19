---
section: Fixed
---

Sandboxed script steps start again on a standard install. Conveyor keeps its own executable under `~/.local/share`, which the script sandbox protects, so a step failed with `script mount … would expose the protected service location …` unless the workspaces folder was also under `~/.local/share`. The sandbox now accepts that one executable, read-only; the folder around it stays protected.
