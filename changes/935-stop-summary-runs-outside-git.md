---
section: Fixed
---

Codex runs now start in a folder that is not a Git checkout, which is where the Operator's stop-summary runs work. Every stop-summary run on the Codex harness had failed with "Not inside a trusted directory". A stop-summary run now shows in the item's Activity, and a failed one shows Codex's own message as its reason. It is still not retried, and the item's stop reason on the dashboard is unchanged.
