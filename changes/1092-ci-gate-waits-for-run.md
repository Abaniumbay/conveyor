---
section: Fixed
---

The CI gate no longer asks GitHub to rerun a check while its workflow run is still in progress. A failed or cancelled check whose run has not finished is waited for, and the first failure and the rerun are decided once it has; the Operator's rerun tool replies `deferred` meanwhile. A rerun GitHub still refuses with HTTP 403 because the run is in progress leaves the gate pending instead of stopping the item with a missing-permission message; any other 403 still names the Actions write permission.
