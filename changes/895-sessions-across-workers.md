---
section: Changed
---

An agent that asked a question can go on from its session on any machine: on another worker, or back on this one, with its commits and uncommitted files. A container run now sees only the session it resumes, not the harness's whole session folder. When the stored session is missing, damaged or larger than 32 MiB, the agent starts a new one with the question and its answer instead of failing, and the item's conversation says why.
