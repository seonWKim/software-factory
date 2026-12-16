# History: 09-dashboard-chat-replies

Replaced decisions of [09-dashboard-chat-replies.md](../09-dashboard-chat-replies.md), newest first.

- **The stopped note said the answer may still be saved in the session** (until 2026-12-17, schedule daily-design-review; the stopped-reply decision of 09-dashboard-chat-replies.md). `chat.stoppedNote` read "Stopped. The full answer may still be saved in the session." and `chat.stopped` read "Stopped. The chat may still finish its answer; it is not shown here."; the server keeps no stopped answer, so neither was true. Now both say what was kept and to ask again.
- **A reopened chat had the words, not the cards; the merge card repeated its reason on every row** (until 2026-12-14; decision in 09-dashboard-chat-replies.md). `restored` built each reply from the transcript's text only, and each bulk row showed the same `merge_pending` reason.
- **A reply that named items was plain text** (until 2026-12-12, wi_defa53f1; decision in 09-dashboard-chat-replies.md). Before: the reply carried store words and ids ("spec_pending", "blocked_on: human") and told the owner to type `/approve`; a bulk request was one write per item inside the chat step limit. Now the reply carries item cards and one bulk card, built server-side.
