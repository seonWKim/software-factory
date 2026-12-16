## History

- **Each eval question ran once and its line showed only PASS or FAIL** (decision changed 2026-12-05, wi_67410d52). Before: `runChatEval` sent each question through `chatTurn` once and the judge graded that one reply; the line was `PASS` or `FAIL` and the question id, the summary the passed count with the bar; the throwaway store dropped the turn's spend row, so no tokens were reported; `npm run eval:chat` took no flags, so a `CHAT_SYSTEM` change had no base-vs-head check before it merged.

- **The daily chat eval only logged its result** (decision changed 2026-11-27, wi_94ad6bab). Before: a daily run below its bar, or one that threw, ended in a log line (`chat eval run finished` or `chat eval run failed`) and nothing in Needs you; on 2026-11-27 the 00:00Z run passed 0 of 12 and chat stayed broken for about 15 hours unseen. Replaced by the `chat_eval_failed` Needs-you alert of [04-chat-agent](../04-chat-agent.md); the bar and the eval questions are unchanged.

- **Not built: running the eval suite here** (decision changed 2026-11-27, local-task-tk_eea9af6d phase 3 of 3). Before: the eval questions were checked in and only their shape was tested; nothing sent them to the chat, judged a reply or held a pass bar. Replaced by the daily eval run and the pass bar of 8 of [04-chat-agent](../04-chat-agent.md).
