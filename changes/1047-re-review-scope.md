---
section: Changed
breaking: true
---

A re-review now covers only what the item changed since its last completed review. Conveyor remembers the head of each item's last completed review, whichever agent did it, and gives every later review the exact range "from commit A to commit B" in its prompt and in `change.get` (`reviewScope`); commits that came from the base branch in a rebase are not part of it. In a re-review `change.comment` refuses a new finding anchored to a line outside the range and says so; a `security` finding and a change-level finding (no `path`) are still accepted, and the first review is unchanged. The packaged reviewer instructions say so; a repository that copied `reviewer.md` should take the new step 9. Reviewer agents or scripts that anchor new findings to unchanged lines must report them as change-level findings (omit `path` and `line`) or as `security`.
