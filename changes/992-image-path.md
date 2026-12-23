---
section: Fixed
breaking: true
---

An agent that runs in a container (`settings.image`), on the coordinator or on a worker, now gets the image's own `PATH`. Before, it got the `PATH` of the coordinator's service, so tools the image installs (such as Flutter or Java) were not found and host directories came first. A `PATH` set to a value in `settings.environment` at any level is still passed as written; an empty `PATH` leaves the image's. Operators whose image relies on directories that only the service's `PATH` names (for example a tool folder mounted with `toolchainPaths`) must set `PATH` explicitly in `settings.environment` of that repository, stage or agent. Script steps in a container already behaved this way, and runs without an image keep the service's `PATH`.
