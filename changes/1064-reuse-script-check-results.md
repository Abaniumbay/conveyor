---
section: Added
---

A `script.run` step can now opt in to reusing its last successful result with `reuse: unchanged-inputs`. When an exit gate unrelated to the step sends an item back and nothing the step depends on has changed, the script is not launched again, and the item's Activity shows the result as reused with the execution it came from. Reuse looks at the commit, the staged and working files that are tracked or not ignored (their bytes, additions and removals), the merge base with the repository's base branch, the script file, the step's settings, environment and image. For a step on a worker, the image is the one that worker's engine selects now; a worker that predates the question simply runs the step. Failed, interrupted and lost runs are never reused, a step that cannot establish its inputs runs, and steps without `reuse` behave as before. Nothing changes for an installation until a step sets the option.
