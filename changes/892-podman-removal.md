---
section: Fixed
---

Interrupting a step or an agent that runs in a Podman container now ends the container at once. Before, Podman waited up to ten seconds more, and Conveyor could report that the container could not be removed.
