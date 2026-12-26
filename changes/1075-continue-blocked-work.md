---
section: Added
---

A new setting, `settings.continueBlockedWork` (off by default), lets an installation with an Operator configured (`web.steering`) keep an item moving when a delivery agent reports `blocked` only because its own open review findings, failing CI runs of the current head or unsatisfied acceptance criteria still need work. When the agent's reason names only such work and the item's recorded evidence shows it, `agent.run` returns the item to the stage that corrects it, carrying the evidence as required fixes, instead of stopping it. Each continuation uses one return of `settings.maxReturns`, and at the limit the item stops as `blocked` with the usual loop-guard reason. A reason that also names an external prerequisite or a decision for a person, a claim the evidence does not show, `rejected` results and every other status keep stopping as before.
