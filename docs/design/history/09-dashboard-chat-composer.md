# History: 09-dashboard-chat-composer

Replaced decisions of [09-dashboard-chat-composer.md](../09-dashboard-chat-composer.md), newest first.

- **Replaced 2026-12-02 (wi_34fac2db, schedule chat-vs-top-llm-apps-review): "The server is not changed: the turn runs on; recording it as Failed 'stopped' is a follow-up."** Before, Stop aborted only the browser request: the server's turn ran on, spent model cost and stored its reply. Now the server stops the turn and its row ends Failed, reason `stopped`.
- **Replaced 2026-11-30 (wi_d15e61da, schedule chat-vs-top-llm-apps-review phase 2 of 2): the phase poll beside Stop and "No reply text is streamed".** Before, while an answer was pending the page read `chat.turns` (limit 1, query key `["chat", "turns", "phase"]`, once a second, `PHASE_POLL_MS`) and took the newest running turn's `phase`: `writing` read "Writing the answer…", `reading` "Reading your data…", `adding_task` "Adding a task…"; with none known it read "Answering…". "No reply text is streamed and no external call is added." Stop aborted the request and always added the "Stopped" line, even with text. Now the page streams the reply, shows the words from the text alone and Stop keeps the text that arrived.
- **Replaced 2026-11-29 (wi_c3f78bd8): "Answering…" for the first 5 s, then "Answering… N s" as the only words** (the phase words above replaced it).

- **Replaced 2026-12-04 (schedule chat-vs-top-llm-apps-review): "Stop ... keeps the text that arrived as the chat's reply, with no \"Stopped\" line".** The kept text was an ordinary reply, so a cut-off answer looked complete while the server's turn ran on. Now the entry is marked `stopped` and shows a note under its text (09-dashboard-chat-replies.md).
