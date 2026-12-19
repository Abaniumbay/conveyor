---
section: Added
---

`settings.image` (`reference`, optional `pull` of `missing` or `always`, optional `platform` of `linux/amd64` or `linux/arm64`) can now be set in the root `settings`, a repository's `settings`, a native stage's `settings` and the `settings` of a `script.run` step. The most specific level that sets it wins as a whole, and a step with `sandbox: false` has no image. Script steps and agent runs with an image run in a container of it instead of in Bubblewrap; without an image nothing changes.
