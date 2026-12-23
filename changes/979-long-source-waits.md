---
section: Added
---

An item that Conveyor moved to its next stage, but whose source still does not show that stage after more than 15 minutes, is now visible: `conveyor status` lists it in a new `Awaiting source` section with its stage and since when it waits, `conveyor status --json` and the operator MCP's `conveyor_status` carry it as `awaitingSource` (`service.awaitingSource` in the CLI's output), and the dashboard's **Needs you** list shows it with the same facts. Before, such an item only looked active while it held a slot.
