General scheduler: actions on a cadence

A general scheduler: any owner can make the factory run an action on a cadence (daily, weekly, cron-like). The actions are pluggable. The first ones are: build a task, run an agent with a prompt, and run a feedback persona against an app.

## AS-IS → TO-BE

AS-IS:
- Nothing in the factory runs on a schedule the owner sets. A repeating task only shows on the Tasks page; someone has to run `task build` by hand.
- The only scheduled agent work is `scripts/idle-agents.mjs`, a local script for this repo. It runs user-persona feedback agents, with config in a git-ignored `projects.json`, and is started by hand with nohup. Other owners can't use it, and the dashboard can't see it.

TO-BE:
- A **schedule** is a general factory record: an action and its inputs, a cadence (every N minutes/hours/days, weekly on given days, or a cron expression, in the owner's time zone), an optional project, a per-run budget cap, and on/off. The owner manages schedules in the dashboard and the CLI, and every run is recorded with its result and cost.
- **Actions are plugins** (discovered handlers, `accepts`/`canHandle`), so anyone can add a new kind without a core change. First actions:
  - **build**: builds a task into a work item, at most once per occurrence. A repeating task can point at it.
  - **agent**: runs an agent with a prompt in a project's repo, read-only by default. Its output is kept on the run, and it can optionally file tasks (for example a weekly dependency audit or a daily summary).
  - **feedback**: runs a persona (a persona file plus a goal) against a project's running app and files at most N evidence-backed tasks.
- `scripts/idle-agents.mjs` is replaced. This repo's personas (EN/KO users, the backend/frontend/platform dev team, designer, developer) become ordinary feedback schedules, the script and its loop are deleted, and CLAUDE.md's "local development process" note for idle agents is updated.

## Decisions already made (owner, 2026-11-22)
- The scheduler is a general-purpose feature, not tied to this repo or to feedback.
- Build and feedback are both in, as actions of the one schedule model.
- The local idle-agents script is replaced, so there is one way to schedule.

## Constraints
- Core stays project-agnostic. The scheduler core knows only cadence, due time, run records and the action interface.
- Local first: it runs inside the factory process on the Clock port. It needs no launchd and no external cron.
- If a schedule was due while the factory was down, it runs once when the factory comes back, not once per missed slot. Two runs of one schedule never overlap.
- Each run respects its budget cap. Hitting the cap is a checkpoint with a proposed value, not a silent stop.
- Agent runs never read secrets and follow the same sandbox rules as other agent runs.
- The dashboard has full parity with the CLI: list, create, edit, pause/resume, run now, and run history.

## Done when
- A daily schedule fires once per day at its time, in the owner's time zone. A restart or a missed day does not make duplicates, and overlapping runs are refused.
- A build schedule makes exactly one work item per occurrence.
- An agent schedule runs a prompt and keeps its output on the run record.
- A feedback schedule files at most N tasks with evidence.
- A new action can be added as a plugin folder with no core change, and a contract test shows this.
- This repo's idle-agent personas run from schedules, and `scripts/idle-agents.mjs` is gone.
- Schedules and their run history can be managed from both the dashboard and the CLI.
