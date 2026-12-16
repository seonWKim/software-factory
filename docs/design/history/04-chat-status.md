## History

- **A plan answer was the done-when lines and the paths** (until 2026-12-14). `items.plan` answered id, title, done-when lines, paths and `updated_at`: no problem, no decisions, and `rowsRead` did not note it, so the reply had no card. "Show the plan of 86884c01" got 10 lines and a file count.

- **Each chat read passed its answer on as stored** (until 2026-12-14, the top decision of 04-chat-status.md). `items.plan` and other reads of one item took the full ID only, so "show the plan of 4a049fe8" got "Not found". The digest cut an alarm at 140 characters. `items.get` and the rest gave UTC times, and only the digest's own were local. `items.list` had its ranked order only, so a cut list missed most stale items.

- **`items.plans` counted running by phase only** (until 2026-12-13): an item whose run was running but whose phase was blocked_by_task or held was missed, and the says sentence ended with an internal hint about `n`. Replaced: a run in progress counts as running whatever the phase, and the hint is gone.

- **`system.load` answered the programs by name only** (until 2026-12-13, wi_0e12bbe4): every vitest process showed as "node". Replaced by kind and checkout folder (see the topic file).

- **`items.plans` answered a 40-character title and a 30-character summary per item, and the model was to call it** (until 2026-12-13, wi_29abca91). It did not call it and answered titles. Replaced in full: "**The chat answers "what will the factory look like once the queue merges" from `items.plans`** (decision added 2026-12-12, chat-vs-session check, question 8; current; replaces none). `items.plans` (GET, `items-detail.ts`) answers `{ as_of, total, listed, projects }`: `total` counts all open items, `listed` the rows (at most 200), grouped by project because `trimResult` keeps 20 rows of a top-level list but cuts nested ones only by size. A row: short id, title (40 characters), summary (the problem's first sentence, 30), `blocked_on`, for a phase `parent` and `phase`; blocked on the owner first. `CHAT_SYSTEM` sends it with the digest's `next`." The digest's prompt no longer covers this question.

- **`items.merged` read closed items by when they were last updated, with no total, and no question was sent with it** (until 2026-12-13): the model counted the window itself and said 9 for 5, and an older merge touched again counted as new (wi_c814956d asked for the merge records). Replaced: "what ran today `schedules.today`."
