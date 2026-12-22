---
section: Added
---

Release lookups spare Conveyor's own GitHub quota: `release.latest` reuses an answer for one hour across all items and runs, and one run can make at most 30 calls. A reused answer is still recorded on the item that asked, with the time GitHub gave it. A lookup GitHub cannot answer fails; an expired answer is never returned instead.
