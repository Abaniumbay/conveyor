---
section: Changed
---

`conveyor item history` now also lists the item's runs and script steps with how each ended and the machine it ran on, and `--json` adds them as `runs`. `conveyor item logs` names the machine on each event, with `machine` in its `--json` lines. `conveyor status` names the machine of each running entry, with `machine` per entry of `service.active`. Runs without a recorded machine, and installations without a workers endpoint, name none.
