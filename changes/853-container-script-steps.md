---
section: Changed
breaking: true
---

A sandboxed native `script.run` step whose effective image is set (`settings.image`, with `settings.containerRuntime`) now runs in a container of that image instead of in Bubblewrap. The container mounts the working folder at `/workspace`, runs as the service user and receives only the configured environment. Its `writableRoots`, `toolchainPaths` and `readableFiles` are mounted at their own paths. It never joins the host network: without `agentEgress` it has no network at all, and with it only the allowed `httpsHosts` and the repository's `localServices`. Operators who configure an image must set a container runtime and run the service as a non-root user, with rootless Podman or a Docker daemon that is neither rootless nor remaps user namespaces. A step that needs the network needs `agentEgress` on its repository. A step that cannot prepare its image or start its container fails as an infrastructure error and never falls back to Bubblewrap or the host.
