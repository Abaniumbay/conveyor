---
section: Fixed
---

A job whose container runs out of memory is now reported as that. A script step that fails after the kernel killed a process of its container for memory stops the item in needs-intervention, with a reason that names the step and the memory limit and tells you to raise `settings.resources.memory`; the agent is no longer sent back again and again, and the failure is not retried. A script step that succeeds in spite of a kill, and an agent run in which a process was killed, carry on with a warning in the item's history, and an agent's next run is told in its feedback that a command of the previous run was killed for memory. The container engine's own files, such as the empty `oom` file that used to turn up in the working folder and fail `workspace.pushed` with "Workspace has uncommitted changes", no longer end up there, and a file named `oom` that belongs to your repository is left alone.
