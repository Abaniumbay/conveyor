---
section: Changed
---

The staging gate now also runs five more kinds of stop (a container that cannot start, a failing deploy, the review limit, nothing to change, and a stop the Operator clears) and checks that the dashboard shows the same Why as the one Conveyor recorded. It signs in to staging's dashboard with an account whose password it reads from `STAGING_GATE_DASHBOARD_PASSWORD`; `docs/release-testing.md` describes the new staging setup and the new gate options.
