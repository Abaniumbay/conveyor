---
section: Added
breaking: true
---

`conveyor doctor` now checks the container runtime (`settings.containerRuntime`) and, for each distinct `settings.image` reference at any level, that it resolves for the host platform, using the same image preparation as a run. The runtime check accepts exactly what a run accepts: rootless Podman, or a Docker daemon that is neither rootless nor remaps user namespaces. Neither check runs when no `containerRuntime` or image is configured. A configuration with a container runtime or image that is missing, unsuitable, unresolvable or built for another platform now makes `doctor` report a failure and exit with a failing status, where it passed before; set up a supported engine, or fix the image reference or platform.
