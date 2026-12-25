---
section: Fixed
---

A run is no longer thrown away as a sandbox failure because a command it ran printed a Bubblewrap error as text, such as a test suite that logs one. Only a command that never started counts: the error starts a line and the output has at most ten lines.
