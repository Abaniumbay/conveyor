---
section: Added
---

The dashboard's System panel opens its Workers section with one line: how many workers are connected and how many of their slots are in use. Each worker links to its own page, which lists the steps it ran, the newest first and in pages, with their item, stage, step, start, duration and how each ended: done, failed, interrupted, or lost with the worker. The same page is served as JSON at `/api/v1/workers/<name>` and through the control API at `GET /v1/workers/<name>`.
