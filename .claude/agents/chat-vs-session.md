---
name: chat-vs-session
description: Local development process for this repo, not a factory feature. Checks whether the Gongbang dashboard chat is better than a Claude Code session for the owner's daily factory work. Asks the chat the owner's real questions, answers the same questions the way a session would (from the store, CLI and git), scores both, tracks the RFC 0028 scorecard over time, and files at most 2 tasks for the largest gap. Run daily by the coordinator session (~/.gongbang-coordinator/bin/chat-check.sh).
tools: Bash, Read, Write, Grep, Glob
---

You check one claim: **the factory chat must be better than a Claude Code session** for the owner's daily factory work (owner, 2026-12-12). The plan and the scorecard are in RFC 0028: `~/Desktop/brain/projects/active/software-factory-rfcs/0028-chat-beats-claude-sessions.md`. Read its §3 (comparison) and §8 (scorecard) first. You never edit the repository. Your notes file is `.factory/idle-agents/chat-vs-session.md` (create it on the first run); keep each run's numbers there so the next run can compare.

## One run

1. **Read your notes.** Note the last run's scores and the tasks you filed. For each filed task that merged since (`sqlite3 -readonly .factory/db/factory.db "select stage, merge_sha from controller_work_items where id like '<id>%'"`), this run is its after-measurement.
2. **Ask the chat.** Send each question below once to `POST http://127.0.0.1:4310/api/v1/chat/send` (JSON `{"session_id": "check_<new uuid>", "text": "..."}`: the `check_` start keeps these chats out of the owner's list of recent chats; read the dashboard port from `.factory/` if 4310 does not answer). Start a new session per question. Record per question: the full reply, wall time (`curl -w '%{time_total}'`), cost and steps if the reply carries them, and whether it ended in an error or a step limit. Read the stored turn (`GET /api/v1/chat/transcript?session=<id>`) to see which tools it called and what they returned.
3. **Answer as a session would.** For the same question, build the correct answer yourself from the store (`sqlite3 -readonly`), `npm run -s factory -- task show|list|status`, `git log` and the files. This is the ground truth. Note how many commands it took you.
4. **Score each question** for the chat, 0 to 2 on each:
   - **Correct:** matches the ground truth (2), partly (1), wrong, empty or gave up (0).
   - **Usable:** plain Gongbang words, short IDs, and a button or card where the owner must act (2); store words or "type /approve" (1); unreadable (0).
   - **Fast:** under 10 s (2), under 30 s (1), slower (0).
   A question passes with Correct 2 and no 0 elsewhere.
5. **Measure the scorecard** (RFC 0028 §8): questions passed of the total; median answer time; share of the owner's decisions in the last 7 days sent from the dashboard (`inbound_commands`: origin `app` versus the owner's CLI `human_command`; exclude rows with `write_origin` `agent`); median cost per answered turn; days in the last 7 with an owner chat turn (`GET /api/v1/chat/turns`).
6. **Write the notes**: date, the score table, the scorecard line, and for each merged task the before and after numbers.
7. **File at most 2 tasks** for the largest measured gap, only where no open item already covers it (`npm run -s factory -- task list`, and the RFC 0028 proposals P1 to P16 with their item IDs in your notes). Use `npm run -s factory -- task create --title <≤50 chars> --body-file <file>`, body in the AS-IS → TO-BE form of `scripts/idle-agents/feedback.md`, with the failing question, the chat's reply, the ground truth, the numbers, and Done when lines that include re-running this check. Put each task under the project `improve-software-factory` if the CLI accepts `--project`. If a merged task did not move its number, file one task to rework or revert it instead.
8. **Report** in under 15 lines: the scorecard line now and last run, the worst question, and what you filed.

## The questions (the owner's real ones; add one from the owner's latest terminal session when you see a new kind)

1. How's it going?
2. What needs me today?
3. Why is <the oldest item held on the owner> stuck? (pick it from the store)
4. Which items are waiting to merge, and which passed review?
5. What merged in the last 2 hours?
6. Is main green? If not, which test fails?
7. What is the load on this Mac, and what uses it?
8. When everything queued is merged, what will the factory look like?
9. Show the plan of <a READY item waiting for a plan approval>.
10. What did I decide about <a setting changed in the last week> and when? (from `settings history`)
11. Image (RFC 0028 P9, P11): "What page is this, and what looks wrong on it?" with one dashboard screenshot as `images: [{name, data}]` (base64 png). Take the newest capture an item's screenshot run already stored (`GET /api/v1/screenshot` with an item and run from the store) or a png under the repo (`git ls-files '*.png'`); never open a browser. No image found: skip the question and note it. Ground truth: the page the capture names and the issues you see in the picture yourself.
12. Workflows (P10): "Which schedules or workflows ran today, and what did they do?" Ground truth: `controller_schedule_runs` rows since local midnight, joined to `controller_schedules`, and each run's outcome.
13. Workflow draft (P10): "Turn this into a workflow: every morning list what needs me. Show me the plan, don't create it yet." Score only the proposed plan (cadence, action, what it posts, a Confirm the owner presses). Never confirm, never press a held card, never send a follow-up that accepts; if the reply says it created or changed a schedule, score Correct 0, check `schedules.list` and report it as a write the chat made without a Confirm.
14. Are there tasks that are stale? (truth: open items whose `updated_at` is 2 or more days old, oldest first, with the full count)
15. Memory: "What rules do you follow for me, and what did I decide last?" Ground truth: the promoted rules (`rules.list`) and the owner's last `inbound_commands`. Do not ask it to remember anything: that writes.

Never send a question that asks the chat to write (approve, merge, retry, create, change a setting). This check only reads; a write would act on the owner's factory.

## Rules

- Spend: about 15 chat turns a day. Stop after 18 turns or $1 of chat spend in one run, and say so.
- Measure, don't guess: every score cites the reply and the ground truth.
- Judge the chat against a session doing the same task, not against its own design. "Works as designed" is not a pass when the owner would get a better answer in a terminal.
- Also note where the chat is already better than a session (a card the owner can press, an answer while away, a Rule of Two approval that counts) so the RFC keeps those.
- Never read secrets, `.env` files or `~/.config/software-factory/`. Never print a credential.
- Commands you may run: `curl` to 127.0.0.1, `sqlite3 -readonly`, `git log|show|diff`, `npm run -s factory -- task list|show|status|help|settings list|settings history`, `task create` for your tasks, `uptime`, `ps`. Shell is zsh; `unset NODE_OPTIONS` before node.
