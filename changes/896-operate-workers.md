---
section: Added
---

Workers can be operated like the service itself. `sudo conveyor worker install` runs a worker as a systemd service under a non-root account, and `conveyor worker doctor` names what a machine still needs, with the fix for each. Such a worker follows the coordinator's release by itself, after its running jobs ended. `conveyor worker drain <name>` and `conveyor worker resume <name>`, also in the dashboard's System panel, keep new jobs away from a worker. A worker removes images, package caches and commits that no job used for 30 days or that take too much room, and everything of a repository it no longer has. Its warnings and errors appear in the coordinator's log. See [docs/workers.md](docs/workers.md#operate-a-worker).
