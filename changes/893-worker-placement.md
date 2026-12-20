---
section: Added
---

You decide which worker runs what. `workers.machines.<name>` lists the repositories a worker accepts (none by default, and public ones only with `publicRepositories: true`), its labels, slots, and the memory and CPUs of one job. `settings.placement` also takes `prefer-remote`, which runs a step on this machine when no worker is free, and labels: `{ where: remote, labels: [fast] }`. A `remote` step now waits for a worker and the item says what is missing. Steps on workers take no slot of `settings.runners`. The dashboard shows each worker's steps, and an item's Journey shows which worker ran each step. See [docs/workers.md](docs/workers.md).

`settings.resources: { memory: 2GiB, cpus: 1.5 }` limits the container of a script step, on this machine too.
