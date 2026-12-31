---
section: Removed
breaking: true
---

The dashboard no longer has a Graph view, a Label problems view, a Needs attention filter on acceptance criteria, jump links in the item details, or action buttons on Board cards. The Board's family rows and dependency lines show what the Graph showed. An issue with missing, unknown or conflicting stage labels now appears in **Needs you** as blocked, with the label problem as its reason. Pause and resume an item from its dialog. Drain a worker, or let it take jobs again, with `conveyor worker drain <name>` and `conveyor worker resume <name>`; the Status page shows a drained worker but has no button for it. `/graph` and `/attention` lead to the Board.

The Reports view's data (`GET /api/v1/views/reports`) answers with the redesigned report: its per-month, per-week, per-stage and per-item tables are gone, replaced by the trend, the time per stage, the returns and the stops and questions per repository. The Board's `state` filter takes `working`, `waiting` or `attention`; an older value is ignored. Scripts that read `GET /api/v1/views/reports` must read the new fields, and links that pass another `state` value must use one of the three new ones.
