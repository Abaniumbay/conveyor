---
section: Added
---

Repositories can configure `ci.quality: { artifact, path }` beside `ci.junit` to point at a version 1 quality report (`quality-report.json`) produced by CI. The report is read from the completed workflow run at the change head, validated against strict bounds (decoded bytes, check, violation and text lengths), and reported as none, one valid, multiple or one unusable match without echoing report content. `conveyor config check` lists the quality locator per repository. JUnit evidence is unchanged.
