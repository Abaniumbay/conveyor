---
section: Added
---

Agents can look up a GitHub repository's latest release with the new tool `release.latest`, without network access of their own: Conveyor asks GitHub with its own credentials and returns the tag, the commit SHA the tag points to, the release URL and the publish date. Every lookup is recorded on the item, and `release.listLookups` lists them. Agents without a `tasks` list get both tools; an agent with one gets them when you add them to it.
