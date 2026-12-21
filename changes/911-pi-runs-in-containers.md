---
section: Changed
breaking: false
---

A pi agent with an effective `settings.image` now runs in a coordinator container when it logs in with an `openai` or `anthropic` API key (stored in pi's `auth.json` or taken from the provider's key variable) or the `openai-codex` subscription. The login goes through the coordinator's credential relay as in Bubblewrap: the container only holds a per-run placeholder, and the coordinator refreshes an expired subscription token. A login the relay cannot serve (another provider, another provider's OAuth login, a `!command` key, a malformed subscription entry, or a credential variable for another provider) still fails the container's setup, now with a diagnostic naming the provider; run such an agent without an image. A run without `agentEgress` keeps the container network policy with empty allowlists.
