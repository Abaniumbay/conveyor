---
section: Fixed
---

`settings.history.contextSummaryBytes` now sets the most a stage context may take. Before, the service ignored it and always used 65536 bytes, so raising it could not unblock an item stopped with "Context for … is N bytes, over the 65536 byte limit". If you set a value below 65536, it now applies too: contexts larger than it are refused.
