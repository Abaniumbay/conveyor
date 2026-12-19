---
section: Changed
breaking: true
---

A sandboxed native `script.run` step whose effective image is set (`settings.image`, with `settings.containerRuntime`) now runs in a container of that image instead of in Bubblewrap. The container mounts the working folder at `/workspace`, runs as the service user, has no network and receives only the configured environment; the `writableRoots`, `toolchainPaths` and `readableFiles` mounts and the `agentEgress` network policy do not apply to it yet. Operators with an image configured must set a container runtime, run the service as a non-root user with Docker without user-namespace remapping or rootless Podman, and remove the image setting from steps that need network access or those mounts until they are supported. A step that cannot prepare its image or start its container fails as an infrastructure error and never falls back to Bubblewrap or the host.
