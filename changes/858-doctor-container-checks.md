---
section: Added
breaking: true
---

`conveyor doctor` now checks the container runtime (`settings.containerRuntime`: Docker or Podman installed and running rootless) and, for each distinct `settings.image` reference at any level, that it resolves for the host platform, using the same image preparation as a run. Neither check runs when no `containerRuntime` or image is configured. A configuration with a container runtime or image that is missing, not rootless, unresolvable or built for another platform now makes `doctor` report a failure and exit with a failing status, where it passed before; set up rootless Docker or Podman, or fix the image reference or platform.
