# 4. Agents: the owner's chats (list and remove)

**The owner can remove a chat for good: `chats.remove`** (decision added 2026-12-13, owner: "chat should be allowed to be removed as well"; current; replaces none). `POST /api/v1/chats/remove` (`session_id`, owner only); also `factory remove-chat`. `removeChatSession` (`src/impl/store/sql/chat-removal.ts`) is one transaction, safe twice.

- **Deleted.** The messages, the images (a copy on a work item is its own row and stays), the stopped turns' `trajectory`, and the words of held writes nobody confirmed: they become `refused`, so no Confirm runs them. One whose Confirm was pressed already runs.
- **Kept, with no word of the chat.** Its spend rows (totals stay) and its turns' rows (status, reason, times, `item_ids`), which only `chat.turns` (Health's Chat Card) reads. Tasks, changes and their command rows stay.
- **It does not come back.** `controller_chat_removals` keeps the session id. `chat.send` with it is a 409 before any model call; `startChatTurn`, `appendChatMessages` and `finishChatTurn` read it in their own transactions, so a late writer stores no word. A notice on its way there goes to the next chat.
- **Refused (409).** While a turn of it runs, and for the Factory thread. A turn still `running` after an hour (`CHAT_TURN_LOST_MS`) was lost by a restart: it blocks nothing.
- **From a chat turn** it is held for the owner's Confirm in `full` too, since `chats.remove` declares no `without_asking` (design 08-permissions). Tests: `tests/api-chats-remove.test.ts`.

**`chats.recent` lists the owner's chats, one row per session, and only real conversations** (decision added 2026-12-13, wi_596843be phase 1; current; replaces "a list of chats is made from `chat.turns`", see History; the page: [09-dashboard-chat.md](09-dashboard-chat.md)). `GET /api/v1/chats/recent` (`src/api/capabilities/chats.ts`), `limit` 20, at most 100: `chats` (`session_id`, `preview`, `last_at`) and `total`, which counts all. Store: `listChatSessions`, `countChatSessions`.

- **Left out, and not counted.** A chat whose first message has no words, the Factory thread (`cs_factory`: `chat.send` refuses to continue it) and an automated check's chat: `check_` starts its session id (`.claude/agents/chat-vs-session.md`).
- **Order.** `last_at` is the owner's newest message, not the session's: a notice the factory appends (09-notifications) moves no chat.
- **Title.** The first question, scanned whole, then cut by `previewOf`. Tests: `tests/api-chats-recent.test.ts`.

- Replaced decisions are in [history/04-chat-agent.md](history/04-chat-agent.md), the history of the chat turn these decisions were split from on 2026-12-13.
