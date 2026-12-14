# History: 09-dashboard-chat-replies

Replaced decisions of [09-dashboard-chat-replies.md](../09-dashboard-chat-replies.md), newest first.

- **A reopened chat had the words, not the cards; the merge card repeated its reason on every row** (until 2026-12-14; decision in 09-dashboard-chat-replies.md). `restored` built each reply from the transcript's text only, and each bulk row showed the same `merge_pending` reason.
- **A reply that named items was plain text** (until 2026-12-12, wi_defa53f1; decision in 09-dashboard-chat-replies.md). Before: the reply carried store words and ids ("spec_pending", "blocked_on: human") and told the owner to type `/approve`; a bulk request was one write per item inside the chat step limit. Now the reply carries item cards and one bulk card, built server-side.
