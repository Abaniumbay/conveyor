---
section: Added
---

An item that only waits for a person's approval now says so. **Needs you** lists it first, under "Approval needed", with an approval marker instead of the red stop marker, the reason in plain words (for protected paths: that the change modifies protected files, and which changed paths matched), a link to the change request and a primary **Approve** button for a superuser. Other users see the reason and that a superuser must approve. The item page shows the same as a banner above the item's facts, and the board card shows an "Approval needed" badge. This covers protected paths, configured manual gates, entry approvals and board approvals required by an approval label. An item that is stopped is still listed as stopped. Approving a protected-paths change that has new commits since the page was shown is refused with a plain message that it must be reviewed again.
