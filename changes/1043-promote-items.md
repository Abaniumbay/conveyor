---
section: Added
---

An operator can promote one item so that it goes first wherever items wait for their turn: for a free worker or runner, for a slot of a stage or a repository, and for an in-progress slot of its repository. Use **Promote** and **Undo promotion** on the item's page in the dashboard (superuser accounts), or `conveyor item promote <item>` and `conveyor item unpromote <item>`. The item stays first through all its stages until it is done or the promotion is undone, and it survives a restart. When several items are promoted, the one promoted first goes first. A promotion never interrupts running work, never exceeds a configured limit and never makes an item with an unmet dependency run: when a promoted item waits for a blocker, the dashboard and `conveyor item show` name the blocker, so that you can promote it too. The board and the item page mark a promoted item. Nothing changes while no item is promoted.
