---
section: Added
---

Script steps can run on a worker. Set `settings.placement: remote` at the root, a repository, a native stage or a step, and a `script.run` step with an image runs in rootless Podman on a connected worker; its output, result and changes come back as if it had run on the coordinator. `conveyor config check` names every step that cannot run there, and why. The default stays `local`, so nothing changes until you set it. See [docs/workers.md](docs/workers.md).
