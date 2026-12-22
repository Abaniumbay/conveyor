---
section: Fixed
---

A Claude Code run now records the tokens of every model message it made (each message counted once, and a resumed session counts only its own messages) instead of the smaller figure in the final `result` event, which covered only part of a long run. A run that reports no per-message usage still records the `result` figure.
