---
section: Fixed
---

A pi session whose question is answered on another machine is resumed from its own record. Records are matched by the exact session id, so a record of a session whose id merely ends with the resumed one (`x_s1` for `s1`) is never mistaken for it, and never replaced by the resumed run.
