---
section: Added
---

A run's declared services start in its pod on a worker (#953). Each service listed for a script step or an agent run starts from its image, with its environment and resources, and the run's container starts only after every readiness check passed. The run reaches a service on `127.0.0.1:<port>`; its connection values are set in the run's environment, also for the agent's own commands. A readiness check that does not pass in time fails the step as a setup failure naming the service. The coordinator keeps a compose-style file of the pod, with variable names and no values, and a job asks a worker for its services' memory and CPUs too.
