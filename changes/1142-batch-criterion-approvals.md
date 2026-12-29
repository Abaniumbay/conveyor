---
section: Changed
---

`change.checkCriterion` and `change.uncheckCriterion` take a list, `criterionIds`, for one `headSha`; the single `criterionId` form still works with the same response. A call is all or nothing: an unknown id, a stale head, criteria that cannot be rendered or malformed checklist markers in the pull request refuse every id and record nothing (a malformed checklist used to be recorded anyway), and the error names each refused id. One call reads the change head once, stores the whole batch in one transaction, records one `criterion.approvalChanged` event per criterion whose approval changed (none for an id already approved at that head, or with no approval to withdraw) and updates the pull request checklist at most once. The packaged reviewer instructions now ask the reviewer to approve every verified criterion for the head in one call.
