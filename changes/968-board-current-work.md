---
section: Changed
---

`conveyor board` lists current work by default: items still in workflow, including stopped, paused and backlog items and source-closed items that still need workflow cleanup (#968). Finished Done items and items closed outside the workflow are history; `conveyor board --all` lists them again. The Done count also counts closed items that have no stage.
