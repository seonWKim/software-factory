Replaced decisions of [09-my-day.md](../09-my-day.md), newest first.

- 2026-12-04 (phase 2 of 2 of local-task-tk_08b00657): the extension had no content scripts and read nothing inside a page; its permissions were `tabs`, `storage`, `alarms` and `http://localhost/*`, nothing else. Replaced 2026-12-04 (phase 2 of 3 of local-task-tk_b2536a3e) by a content script registered only for opted-in hosts, the `scripting` permission and optional http and https host permissions.
- 2026-12-04 (local-task-tk_08b00657 split spec): the extension was to send only URL, title and visit start, with duration and tab close left out of the change. Replaced 2026-12-04 (phase 2 of 2, owner answer 1) by optional `kind` (visit, focus, close) and `duration_ms`, which the intake and store take now.
