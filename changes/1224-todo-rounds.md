---
section: Changed
---

Each return to the implementation stage starts a new todo round with an empty list, so the agent writes that round's work only. An interruption, a retry or a failed exit gate continues the current round. The earlier rounds stay readable, read-only and closed, on the item's Delivery tab, and the card and the gate count the current round only. The `todos.js#finished` limit is now `max` (9 packaged; `maxOpen` still works) and counts every todo of the round, and `todo.set` refuses a longer list.
