# 4. Agents: the chat eval suite

**The eval suite runs daily against main, and the chat passes at 8 or more passing questions; `npm run eval:chat` can replay each question and compare head against base** (decision changed 2026-11-27, local-task-tk_eea9af6d phase 3 of 3, and 2026-12-05, wi_67410d52; replaces "each question runs once", see History; current). `src/core/chat-eval.ts` holds the run and its pass rule; it reads no file and builds no provider: its callers hand them in.

- **The pass rule.** A replay passes only when its turn answered, called every tool the question's `tools` lists, and the judge (the same `LLMProvider`, `model_class: "standard"`, fixed `JUDGE_SYSTEM`, given the question, its `judged_answer` and the reply) answers starting "yes". A failed turn or missed tool skips the judge.
- **Replays and compare.** `--replays <n>` (1 to 10, default 1): a question passes when over half pass. `--json <file>` writes rates and tokens; `--compare <base.json>` exits 1 on a drop over `--margin` (0.05). In full: History. Tests: `tests/chat-eval-replays.test.ts`.
- **Sessions**. `sessions` (goal, `opening`, `max_turns` ≤6, `tools`, `edit_turn`) run after the questions: a simulated owner (cheap model) writes each next turn until `DONE` or `max_turns`; `edit_turn` rewrites its last via `replace_last_turn`. The standard judge grades the goal once on the transcript, with tools called. The bar counts questions only.
- **The pass bar.** `CHAT_EVAL_PASS_BAR` is 8 passing questions; `npm run eval:chat` exits 1 below it or on a compare drop, else 0. Tests: `tests/chat-eval-run.test.ts`.
- **The schedule.** `chat_eval.schedule` (`daily`, the only value) turns on the daily run. The unit `src/controller/units/chat-eval/` claims the UTC day through the store cursor `chat_eval:daily` (a conditional advance) and starts the run on main, not awaited.

- Replaced decisions are in [history/04-chat-agent.md](history/04-chat-agent.md), the history of the chat turn these decisions were split from on 2026-12-13.
