---
section: Fixed
---

Codex runs routed through the credential relay start again. Codex opens the Responses API over a WebSocket, which the relay refuses, and with a ChatGPT login it does not fall back to HTTP, so every routed run failed before its first turn (`failed to connect to Responses WebSocket`, logged after a harmless `Failed to refresh token status=401`). A routed run now uses a model provider of Conveyor's own that matches Codex's `openai` provider but has WebSocket turned off.
