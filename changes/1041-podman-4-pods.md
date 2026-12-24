---
section: Fixed
---

Agent runs and script steps start on workers with Podman 4 (such as the one in Ubuntu 24.04). Podman 4 refuses a user namespace on a container that joins a pod, which failed every run with "--userns and --pod cannot be set together"; the pod now gets the `keep-id` user namespace and its containers none. Containers without a pod and Docker are unchanged. `conveyor worker doctor` has a new pod check that creates a pod and a container in it the way a run does, and a CI job now runs the real-Podman tests on Ubuntu 24.04's Podman 4.9.
