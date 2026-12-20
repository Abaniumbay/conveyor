---
section: Added
---

Other machines can join an installation as workers. Set `workers.url` (and a reverse proxy to `workers.listen`), create a single-use token with `conveyor worker enroll <name>`, then run `conveyor worker join <url>` and `conveyor worker` on the new machine. `conveyor worker list` and the dashboard's System panel show which workers are connected, and `conveyor worker revoke <name>` ends a worker's access. Workers are given no jobs yet; see [docs/workers.md](docs/workers.md). Nothing changes unless `workers` is configured.
