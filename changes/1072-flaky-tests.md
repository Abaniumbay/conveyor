---
section: Added
---

Conveyor finds flaky tests by name and files a repair issue for each, in the repository where it failed. A test is flaky when it fails and passes on the same commit (in CI or in a script check), when repeated runs of one commit fail in different tests, or when it fails the same way on the base branch. Tests are named from the JUnit report configured in `ci.junit` and, without a usable one, from the runner's log; a check whose failing test is not known is recorded under the check's name. Each repair issue is enrolled like any other and asks for the cause to be removed (no skipping, no weaker assertion, no retry), with at least 20 passing executions under parallel load stated in the fix's pull request.

At the required-CI gate, a first failure in a named test is rerun once on the same head before it goes back to the builder, and a failure that is only known flaky tests is rerun instead of returned; a failure the change may have caused still goes back. `ci.flaky.maxReruns` (default 1, `0` turns automatic reruns off) bounds the reruns per failed check and head, counting the diagnostic rerun, and `ci.flaky.fileIssues` (default `true`) turns the repair issues off. When the budget runs out the item stops for intervention and the reason names each failing test and its issue. A rerun that fails in different tests than the original no longer reports "not a random failure". A `replay-safe` script step that fails in a named test is applied again before its failure is returned; `reconcile` steps are never applied again by this policy.

On upgrade, a failure in a test the log or report names is now rerun once before it returns to the builder; set `ci.flaky.maxReruns: 0` to keep the previous routing.
