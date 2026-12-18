---
section: Fixed
---

Loopback is always exempt from the egress proxy in a run network. `NO_PROXY` and `no_proxy` now always list `127.0.0.1`, `localhost` and `::1`, whether or not `localServices` is configured. Before, they were empty without a loopback forward, so tools that talk to a server on loopback inside the sandbox (for example `flutter test`) had their requests sent to the egress proxy, which refused them. No egress policy changes.
