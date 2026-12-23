---
section: Added
---

`conveyor db vacuum` compacts the stopped coordinator database and returns its free pages to the disk (#965). It refuses while the service runs, prunes nothing and checks SQLite's integrity before and after. The operations guide lists the preparation: stop the service, back up, check free disk space, and start it again afterwards.
