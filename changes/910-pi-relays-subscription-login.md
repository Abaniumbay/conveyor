---
section: Changed
breaking: true
---

A pi agent in Bubblewrap that logs in with the `openai-codex` subscription (an `oauth` entry in the service's pi `auth.json`) no longer holds that login: its model requests go through the coordinator's credential relay to the ChatGPT backend, and the agent only holds a placeholder. The coordinator refreshes an expired access token itself, once for all concurrent runs, and writes the refreshed entry back to `auth.json` without touching other providers' entries. Without `agentEgress` such a run now has no network other than the relay, where it used to have unrestricted networking; operators whose agents need other destinations must configure `agentEgress` with those hosts. A run no longer writes a refreshed subscription login back from its private home, and a run that does not use the subscription no longer gets it in its private copy of `auth.json`. A relayed run is refused when one of its mounts would show the file the login is stored in. Other providers' OAuth logins are unchanged.
