---
section: Changed
---

The live dashboard reads only the 50 newest finished items and the items still in progress from the database, instead of loading every stored item on each rebuild. Older finished items, the Done total, search, load more, item links and reports are unchanged, and a new migration adds the indexes they read through.
