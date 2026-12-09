Show which factory data a reply was read from (tool-use disclosure)

ChatGPT, Claude and Gemini show "searched…" or "used tool X" chips under an answer, so the reader can judge where it came from. Our chat answers from `call_feature` and other read-only tools, but the page shows only the final text, and the web chat views have no tool-call display. For "What needs me today?" the owner cannot tell whether the answer came from live data or from guessing.

Suggestion: `chat.send` already runs the tools, so have it return the names of the read tools it called this turn, deduplicated, as a small `sources` list (e.g. `items.list`, `context_read: notes/x.md`). `ChatReply` shows them as one `text-sm text-text-2` line under the reply, above Copy. Make no extra remote read and keep the data out of the stored text. Declare the field in `src/api/capabilities/chat.ts` first, since the project is headless first. Add a topic decision in `docs/design/09-dashboard-chat-replies.md`.

Evidence:
- `web/src/views/chat-parts.tsx:36`: export function ChatReply({ text, note, stopped, regenerate }
- `src/core/chat-agent.ts:192`: const offered = chatTools(d.broker);

Filed by schedule `chat-vs-top-llm-apps-review` for its occurrence due 2026-12-04T06:00:00.000Z.
