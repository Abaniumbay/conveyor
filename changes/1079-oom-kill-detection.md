---
section: Fixed
---

A process killed for memory in a Podman container is no longer missed when the container ends right after the kill. A Podman container's command now runs through a small `/bin/sh` wrapper that copies the container's own memory events to a folder made for it on the host when the command ends, and Conveyor reads that file, so it no longer depends on reading a cgroup that `--rm` removes with the container. Signals, the exit code and the command's input and output pass through unchanged; an image without `/bin/sh` now fails the step with a message that says so. The Real Podman 4.9 job also repeats the out-of-memory tests 50 times in a row under load and stops at the first failure.
