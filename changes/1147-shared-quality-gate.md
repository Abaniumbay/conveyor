---
section: Changed
---

CI now runs the shared quality-gate action with the limits in `quality/config.toml`, and the repository's own copy of the quality tooling is removed. The architecture scanner gained a `--check` mode that prints each violation outside its allowlist as `path:line: message` and exits non-zero.
