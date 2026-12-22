---
section: Changed
breaking: true
---

Workers no longer have machine labels or repository lists. Any connected, enrolled worker may take a job of a private repository, with no `workers.machines` entry; a public repository, or one whose visibility is not known, still goes only to a worker with `publicRepositories: true`. `workers.machines.<name>.labels`, `workers.machines.<name>.repositories` and the `labels` of the long form of `placement` were removed: a configuration that sets one fails to load with an error that names its path. Run `conveyor config migrate` to remove them. The dashboard no longer says a worker "accepts no repository yet".
