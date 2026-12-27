---
section: Fixed
---

A stopped item now says its real cause and offers options that fit it, without the Operator: the return limit, a required CI check or known flaky tests that failed again after their rerun, an out-of-memory script step, repeated infrastructure failures, a GitHub or script outage and every other stop Conveyor makes name what happened, and a plain retry is no longer recommended where it cannot help. An agent that stops an item can return its cause and two to four options (one recommended); the owner chooses among them on the dashboard or with `conveyor item choose`, and the chosen option goes to the next run. When the Operator could not write its explanation, the item says so.
