---
section: Fixed
---

A process killed for memory in a Podman container is no longer missed when the container ends right after the kill. The memory watch now finds the container's cgroup from the process id Podman writes when it creates the container, before the command runs, instead of searching the cgroup tree while the container may already be gone, and it reads the kernel's memory events the moment they change. The Real Podman 4.9 job also repeats the out-of-memory tests 50 times in a row under load and stops at the first failure.
