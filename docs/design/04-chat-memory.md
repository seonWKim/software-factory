# 4. Agents: the chat memory block

**The chat has a memory block: the promoted rules and the owner's last decisions, and "remember this" files a rule candidate** (decision added 2026-12-13, RFC 0028 P8, wi_7be91ace; current; replaces "each chat starts empty", see History). Before this the model got `CHAT_SYSTEM` and the history only.

- **The block.** `buildChatMemory(rules, decisions)` (`src/core/chat-memory.ts`): the promoted rules first, then the decisions, at most 1,500 estimated tokens (characters / 4, as `chat-history.ts`). Over it, the oldest decisions go first, then the oldest rules. `chatTurn` adds it to the system prompt of each model call when `ChatDeps.memory` is set; the scanner checks it first.
- **Where it comes from.** Rules: the `rules.list` capability (`applied.rules`), so the ledger plugin is the only code that opens the agents home; the chat reads no file there. Decisions: `store.recentDecisions(10)`, the owner's `inbound_commands` rows (`write_origin` `human_command`, origin not `agent`), newest first, with the `note` or `text` argument and the item.
- **The flag.** `chat.send` takes `memory` (default true). False: `deps.memory` is not set, so no block is added and neither source is read. The composer's Memory chip sends it ([09-dashboard-chat.md](09-dashboard-chat.md)).
- **Remember this.** The `remember_rule` tool is the write `rules remember` (`CHAT_REMEMBER`, key `rm_<turn id>_<n>`), calling `rules.remember`: the ledger's `capture` with session `chat_<turn id>`, the owner's words as the pushback, an empty proposal. It declares itself reversible: held in `ask_all`, run in `ask_irreversible` and `full`. A confirm of the held write runs it through `HELD_CAPABILITIES`. The result is a candidate on the Rules page; it promotes nothing.
- Tests: `tests/chat-memory.test.ts`.

- Replaced decisions are in [history/04-chat-memory.md](history/04-chat-memory.md); this section was split out of [04-chat-agent.md](04-chat-agent.md) on 2026-12-13, with no decision changed.
