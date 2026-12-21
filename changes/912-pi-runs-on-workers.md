---
section: Added
---

A pi agent can now run on a worker (`settings.placement: remote` or `prefer-remote`) when it logs in with an `openai` or `anthropic` API key or the `openai-codex` subscription. The worker runs its own pi in a container and holds only a per-run placeholder; the model requests go through the connection to the coordinator, which keeps the login and refreshes an expired subscription token. A login that cannot be relayed fails `conveyor config check` for a `remote` step, naming the provider and the reason, and fails the run's setup before pi starts. A worker advertises pi when its `pi --version` answers.
