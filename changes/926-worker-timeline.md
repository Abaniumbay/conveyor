---
section: Added
---

A worker's page now shows a timeline, newest first: when the worker connected, was lost, was drained and resumed, and when its release changed, with the release before and after (recorded from now on). `conveyor worker show <name>` prints the worker's state, slots, steps and timeline; `--json` prints the same data as the control API, and `--before` pages through the steps.
