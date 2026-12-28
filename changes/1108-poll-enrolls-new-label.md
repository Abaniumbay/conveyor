---
section: Fixed
---

A repository without a managed webhook now enrolls an issue labelled on GitHub at the next periodic read: the read takes the issue listing and the changed issues' event history from GitHub instead of the hour-old copy. A blocked enrollment, an unreadable event history and a failed issue listing are logged with the repository and the issue.
