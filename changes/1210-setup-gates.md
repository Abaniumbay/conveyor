---
section: Added
---

The dashboard's Setup page shows each stage's enter and exit gates, read-only, in the order Conveyor evaluates them. A function gate shows its reference, `with` values, what a failure does and the code of the gate file the next evaluation loads (a file in `<home>/scripts/` in place of the packaged one, or the reason it cannot be read); a built-in check shows its description and settings; a repository's overrides appear next to the pipeline's values; each entry names the files to edit, relative to the home. The code is shown as plain text and travels only over `/api/v1/views/setup` to signed-in accounts. See docs/dashboard.md.
