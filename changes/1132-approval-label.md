---
section: Added
breaking: true
---

A label now requires a person's approval for one item at one stage: `conveyor:<stage>:approval-required`, or the name set for that stage in the new `labels.approvalAliases`. The dashboard switch, the new `conveyor item require-approval <item> --stage <id> [--off]` command and the new `item_require_approval` operator MCP tool add and remove it, and `conveyor item show` lists the stages that need approval. The label is now the only record of the requirement, so the board switch no longer keeps a copy: on upgrade, requirements set on the board for items still in play become labels, and Conveyor creates the approval labels with the other system labels. A label of that form that matches no stage only warns.
