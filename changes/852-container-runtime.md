---
section: Added
---

`settings.containerRuntime` (`engine` of `docker` or `podman`, optional `ociRuntime`) can now be set in the root `settings`, and `config check` reports an error when a step has a `settings.image` and the root sets no `containerRuntime`. A new `prepareImage` makes a step's image present for the host platform (`linux/amd64` or `linux/arm64`) by pull policy, failing before any runtime call on a platform mismatch. Nothing runs in a container yet.
