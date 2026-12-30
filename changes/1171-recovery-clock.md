---
section: Changed
---
Stop recovery takes the time of its window, its backoff waits and the interruption of a run at the window's end from an injected clock. The service gives it the system clock and real timers, so nothing changes in production; the recovery tests move a controlled clock instead of depending on machine speed.
