---
section: Added
---

`conveyor config migrate --preserve-script-host --to <dir>` writes a separate configuration that explicitly keeps native script steps on the host. It marks steps in stage lists, named pipelines, and repository overrides with `with.sandbox: false`. You can remove the setting from individual steps.
