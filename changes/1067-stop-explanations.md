---
section: Changed
breaking: true
---

A stopped item now explains itself in plain words and offers two to four options, one of them recommended. The explanation has five parts: what happened, why and how certain the cause is, what the stop holds up, who has to act, and the options. It shows on the dashboard, in the status comment, in `conveyor item show` and `conveyor status`, and in the push notification. Choose an option on the dashboard or with the new `conveyor item choose <item> <option>`, or answer in your own words with `conveyor item answer <item> <text>`. A retry chosen for later survives a restart.

What operators must change: scripts that read `conveyor status` or `conveyor item show` now see the what-happened sentence in place of the start of the reason, and `item show` prints the whole reason under "Technical reason" instead of "Blocker:" when the item has an explanation. The Operator tool `operator.recordStopSummary` and the event `item.stopSummaryRecorded` are replaced by `operator.recordStopExplanation` and `item.stopExplanationRecorded`; an Operator agent whose `tasks` list names the old tool must name the new one, and the example Operator instructions are updated.
