---
section: Added
---

The System panel and `conveyor worker list` (also with `--json`) name a worker's problems, each with a sentence that says what to do: little disk space (free disk below 15%), little memory (more than 90% in use), an unstable connection (lost 3 or more times within the hour), a different release for more than 30 minutes, and a configured worker lost for more than 5 minutes. The coordinator's own disk and memory use the same thresholds. A problem goes as soon as its condition no longer holds.
