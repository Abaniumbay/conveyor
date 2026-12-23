---
section: Changed
breaking: true
---

Every agent, script-step and run-network holder container Conveyor starts, and the container of the base tests of a change, now runs with an init process as PID 1, so commands that a test suite leaves behind (mostly `git`) are reaped instead of staying as zombies until the container stops. Before, long runs could use up the container's process limit and end with "Claude Code exited with code 133/139". Docker uses its own `docker-init`. Podman needs an init binary on the machine: operators of workers, and of a coordinator with `settings.containerRuntime` set to Podman, who have none must install `catatonit` (Debian, Ubuntu, Raspberry Pi OS: `sudo apt install catatonit`) or set `init_path` in `containers.conf`, or those container launches fail. `conveyor worker doctor` now has an "Init process" check that reports a Podman that cannot start a container with an init process, with this fix.
