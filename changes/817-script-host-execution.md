---
section: Added
---

A native `script.run` step can state `with: { sandbox: false }` to opt out of sandboxing explicitly. In this release every script step still runs on the host, whether or not the setting is given. `conveyor config check` now lists each effective native script step by repository, stage and step as explicit or implicit host execution, and `config check --json` adds the same list as `scriptSteps`. `sandbox` accepts only a boolean.
