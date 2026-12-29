---
section: Added
---

A `claude-code` harness entry takes an optional `apiUrl`: the HTTPS base URL its runs' model requests go to, such as a gateway in front of Anthropic's API, instead of `https://api.anthropic.com`. The credential still stays on the host with the run's relay, and the setting applies to the Operator's runs too.
