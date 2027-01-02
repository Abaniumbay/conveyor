---
section: Added
---

A Codex or Claude Code login that expired or was refused no longer fails items one by one. Conveyor marks the harness as unavailable: items with another agent on a working harness use it, all others wait with a reason naming the harness, without a stop and without using `settings.retries`. The login is checked every 5 minutes and waiting items continue by themselves once it works. The owner gets one notification per harness, and the dashboard's System attention shows the harness, since when and how many items wait.
