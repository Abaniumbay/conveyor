---
section: Changed
breaking: true
---

A pi agent in Bubblewrap that logs in with an `openai` or `anthropic` API key (from the service's pi `auth.json`, `credentialVariables` or `settings.environment`) no longer holds that key: the model request goes through the coordinator's credential relay, and the agent only holds a placeholder. Without `agentEgress` such a run now has no network other than the relay, where it used to have unrestricted networking. Operators whose agents need other destinations (package registries, web access) must configure `agentEgress` with those hosts. Other providers and OAuth logins are unchanged, except the `openai-codex` subscription login, which is relayed as well (see the next entry).
