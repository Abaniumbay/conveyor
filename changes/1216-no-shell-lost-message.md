---
section: Fixed
---

A script step on Podman whose image has no `/bin/sh` is reported as a missing shell even when the engine's own message is lost and the step only ends with exit code 1: the worker now also tells that the container's command wrapper never ended.
