---
section: Added
---

`settings.containerRuntime` (`engine` of `docker` or `podman`, optional `ociRuntime`) can now be set in the root `settings` and names the engine that runs the configured images; `config check` reports an error when a step has a `settings.image` and the root sets no `containerRuntime`. Before a run, the image is made present for the host platform (`linux/amd64` or `linux/arm64`) by its pull policy, and an image that requires another platform fails before any runtime call.
