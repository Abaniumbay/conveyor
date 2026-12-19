---
section: Changed
breaking: true
---

`conveyor config check` now checks that each effective sandboxed native `script.run` step can be set up, without running it. It reports each step that cannot, by repository, stage and step with the reason (`--json`: `sandboxSetupErrors`, and `valid` is `false`), and exits 3 in text and JSON mode; an automation that relied on exit 0 for such a configuration now fails. Rejected are, for example, a script, readable file or writable root under a protected service location such as the service user's `~/.config` or `~/.local/share`, a missing readable file, and an interpreter that is not installed. To upgrade, fix the reported step (move the script, correct the path or install the interpreter), or set `sandbox: false` on a step that must run on the host. Steps with `sandbox: false`, skipped and legacy stages and the packaged placeholder scripts are not checked, and the repository folder stands in for the working folder, so a folder that does not exist yet is not an error.
