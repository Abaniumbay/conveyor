---
section: Added
---

Agents can resolve a public container image's tag on Docker Hub or `ghcr.io` to digests with `release.latest`, for example to pin a base image, without network access of their own. Conveyor asks the registry itself, without credentials, and returns the digest of the tag's index and that of each requested platform's manifest. The machine Conveyor runs on must reach `registry-1.docker.io`, `auth.docker.io`, `ghcr.io` and the hosts these redirect image downloads to; do not add them to an agent's `httpsHosts`.
