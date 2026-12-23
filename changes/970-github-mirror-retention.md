---
section: Added
---

`settings.retention.githubMirror` (default `30d`) deletes cached GitHub reads owned only by finished work (item closed on GitHub, no open pull request, no pending question) once they were last written longer ago than that. Entries shared with open work, listings and rows whose owner cannot be established are kept; `conveyor cleanup` reports how many it deleted.
