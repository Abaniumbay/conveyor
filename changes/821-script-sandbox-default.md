---
section: Changed
breaking: true
---

A native `script.run` step now runs confined in Bubblewrap by default, for both `apply` and `observe`: an empty filesystem with only the working folder, the script, `with.readableFiles`, and the `writableRoots` and `toolchainPaths` granted at the root, repository, stage and step (`with.settings`), a private `HOME` and `TMPDIR`, and, under repository `agentEgress`, the script network policy with the `httpsHosts` of the same levels. A step that cannot be set up fails as an infrastructure error and is retried; it never falls back to the host. `with: { sandbox: false }` is the only opt-out and keeps the previous host execution. `conveyor config check` and `--json` `scriptSteps` now list only steps with `sandbox: false`. To upgrade, run `conveyor config migrate --preserve-script-host --to <dir>` to keep existing steps on the host, then remove the setting step by step. Legacy script stages and check scripts are unchanged.
