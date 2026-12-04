# 08-activity

Replaced decisions of [08-activity.md](../08-activity.md), newest first.

- 2026-12-04 (phase 1 of 2 of local-task-tk_eae21a62 and phase 1 of 3 of local-task-tk_eae21a62-phase-2): the event capabilities were named `activity.recent` and `activity.clear`, no HTTP route took events, and a lookup by token hash found only an enabled source (a disabled one looked unknown). Replaced 2026-12-04 by `day.recent` and `day.clear` (same paths), the intake `activity.ingest`, `day.sources`, `day.pair` and `day.set-source`, and a lookup that finds disabled sources too.
- 2026-12-04 (phase 1 of 2 of local-task-tk_eae21a62): `activity.skip_hosts` defaulted to empty, so every host was stored unless the owner listed it. Replaced 2026-12-04 by the mail and bank hosts as the default skip list.
