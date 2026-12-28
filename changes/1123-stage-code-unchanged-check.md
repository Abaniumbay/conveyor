---
section: Added
---

A stage gate can now check that the item's code did not change while it was in the stage: add `change.codeUnchanged` to the stage's exit gate with `onFail: { return: <earlier stage> }`, and a change made by an agent, a script or a person sends the item back for another look. It is opt-in, so existing configurations behave as before; `docs/configuration.md` describes it.
