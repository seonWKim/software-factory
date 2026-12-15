# Settings catalog: controller

The settings that `src/controller/` reads; the index is [docs/settings.md](../settings.md).
Generated from the `*.setting.ts` files by `npm run settings:catalog`; do not edit by hand.
Direction: `tighten-only` keys may only be tightened by a lower level (owner → org → project → pack → user);
`review` keys change only by a reviewed PR to factory.config.json. Guards are never loosened.

| Key | Owner | Changed by | Scope | Direction | Class | Default | What it controls |
|---|---|---|---|---|---|---|---|
| `activity.retention_days` | controller | review | global | free |  | `30` | Days an activity event is kept before the daily retention pass deletes it; 0 keeps every event. |
| `activity.steps_hosts` | controller | runtime | global | free |  | `[]` | Hosts whose page steps are stored (clicks, inputs, submits, selects; never typed text); empty: none. |
| `activity.steps_scope` | controller | runtime | global | free |  | `"listed"` | Where page steps are stored: all (any host the skip and allow lists let through) or listed hosts. |
| `alarm_repeat_count` | controller | runtime | global | free |  | `3` | Matching failed runs on distinct items, or zero-token agent runs in a row, that raise an alert. |
| `alarm_restart_count` | controller | runtime | global | free |  | `5` | Child restarts within 30 minutes that raise an alert. |
| `alarm_window_minutes` | controller | runtime | global | free |  | `60` | Minutes over which the alarm counts matching failed runs and zero-token runs. |
| `appearance` | controller | runtime | global | free |  | `{"mode":"system","theme":"gongbang","see_through":false}` | The dashboard's look: light or dark (system, light, dark), the palette, and see-through panels. |
| `auto_grant_test_paths` | controller | runtime | project | tighten-only |  | `true` | Whether an implement run asking for test paths, or up to 3 other unprotected files, gets them once. |
| `auto_merge_max_tier` | controller | runtime | global | tighten-only | dial (approve_merge) | `0` | In auto mode, the highest tier (0 to 3) a reviewed local change merges at by itself; 0 is none. |
| `conflict_hotspot_threshold` | controller | runtime | global | free |  | `3` | Conflicts or held items on one file in 7 days that file a task to reduce conflicts on it. |
| `contexts` | controller | runtime | global | free |  |  | The context folders the chat reads, set by the owner; none set: the config file's list applies. |
| `contexts_enabled` | controller | runtime | global | free |  | `{}` | Which context folders the chat reads, by name; a name not listed keeps its config enabled. |
| `coordinator` | controller | runtime | global | free |  | `false` | Whether the coordinator runs its cycle every 15 minutes and acts on the work items. |
| `dials` | controller | review | global | tighten-only | dial |  | The lowest tier that needs a spec approval; its auto_merge_max_tier stays 0 (the setting decides). |
| `floors` | controller | review | project | tighten-only | dial | `[]` | Paths that raise a work item's tier to at least a given tier when a change touches them. |
| `hold_policy` | controller | runtime | global | free |  | `{"mode":"run_after_minutes","minutes":120}` | What a run held by coordination cost does: wait for /approve, start after some minutes, or start. |
| `host_process_growth_gb_per_day` | controller | runtime | global | free |  | `2` | Gigabytes a day one process may grow, over the last 24 hours, before the memory alarm names it. |
| `host_process_limit_gb` | controller | runtime | global | free |  | `8` | Gigabytes of resident memory one process may hold before the memory alarm names it. |
| `host_samples_retention_days` | controller | runtime | global | free |  | `7` | Days a host memory sample is kept before the alarm step deletes it. |
| `host_swap_limit_pct` | controller | runtime | global | free |  | `50` | Percent of swap in use above which a host sample counts toward the swap alarm. |
| `host_swap_samples` | controller | runtime | global | free |  | `3` | Host samples in a row (one per 10 minutes) over the swap limit that raise the swap alarm. |
| `hotspot_weight` | controller | runtime | global | tighten-only |  | `3` | Weight of a shared hotspot path in the coordination cost of two runs side by side. |
| `max_attempts` | controller | runtime | project | tighten-only |  | `3` | Task failures of one step before the work item blocks on a human. |
| `max_coordination_cost` | controller | runtime | global | tighten-only |  | `2.5` | Coordination cost at or above which an implement run waits for the work it shares files with. |
| `max_loops` | controller | runtime | global | tighten-only |  | `3` | Review feedback loops on one change before the work item blocks on a human. |
| `max_restart` | controller | runtime | global | tighten-only |  | `3` | Infra failures of one step (lease loss, timeout, crash) before it blocks on a human. |
| `mechanical_weight` | controller | runtime | global | tighten-only |  | `0.25` | Weight of a shared mechanical path (index and History lines), above 0 and below 1.0. |
| `merge_queue.depth` | controller | review | global | free |  | `1` | Merge queue entries checked at once from the head, each on the base plus those ahead (1 to 10). |
| `mode` | controller | runtime | project | free | dial (approve_merge) | `"manual"` | Manual waits for a person at every spec and merge; auto approves and merges what it may itself. |
| `notice_kinds` | controller | runtime | global | free |  | `["spec","merge","failure","other","finished"]` | Which notices are raised: spec, merge, failure, other, finished; a kind left out raises none. |
| `notify_channels` | controller | runtime | global | free |  | `[]` | Source plugins that also get the owner's notices, e.g. slack; one without notifyOwner gets none. |
| `permission_mode` | controller | runtime | global | tighten-only |  | `"ask_irreversible"` | What a write asks the owner first: every write, only irreversible ones, or none (full). |
| `permission_window` | controller | runtime | global | free |  |  | For the chat only: a timed mode (full for an hour) that ends by itself; then permission_mode. |
| `phases_auto_approve` | controller | runtime | global | tighten-only |  | `false` | Whether a phase spec of an approved split needs no approval of its own. |
| `probe_interval_ms` | controller | runtime | global | free |  | `600000` | How often a stall pause probes the cheap model; a failed probe moves the pause this much later. |
| `quiet_hours` | controller | runtime | global | free |  | `""` | Local window, HH:MM-HH:MM, that holds notices until it ends, then sends one summary; empty is off. |
| `retry_base_ms` | controller | runtime | global | free |  | `60000` | Wait before the first automatic retry; each next retry waits twice as long. |
| `retry_max_ms` | controller | runtime | global | free |  | `1800000` | Longest wait between retries, and the pause after a rate limit with no reset time. |
| `review_time` | controller | runtime | global | free |  | `"09:00"` | Local time, HH:MM, until which asks that are no merge and block nothing are held; empty is off. |
| `session_idle_hours` | controller | runtime | global | free |  | `2` | Hours an interactive session may hold queued runs with no new commit before the idle-session alarm. |
| `spend.coordinator_daily_usd` | controller | runtime | global | free |  | `5` | Dollars per UTC day the coordinator's cycles may spend on model calls. |
| `spend.daily_budget_usd` | controller | runtime | global | free |  |  | Dollars per UTC day; spend at 80% and 100% of it alerts once each in Needs you. None: no budget. |
| `spend.weekly_budget_usd` | controller | runtime | global | free |  |  | Dollars per week from Monday UTC; spend at 80% and 100% of it alerts once each. None: no budget. |
| `standing_approvals.threshold` | controller | runtime | global | tighten-only |  | `10` | Spec approvals in a row, with the spec unchanged, before a standing rule is proposed. |
| `suggestions_max_per_run` | controller | runtime | global | free |  | `5` | The most suggestions one run of a suggest schedule writes. |
| `suggestions_window_days` | controller | runtime | global | free |  | `7` | Days of activity events, counted back from its slot, one run of a suggest schedule reads. |
| `summary_evening_time` | controller | runtime | global | free |  | `"22:00"` | Local time, HH:MM in the machine's zone, of the owner's evening summary post. |
| `summary_morning_time` | controller | runtime | global | free |  | `"08:30"` | Local time, HH:MM in the machine's zone, of the owner's morning summary post. |
| `test_globs` | controller | runtime | global | tighten-only |  | `["tests/**","**/*.test.*"]` | Globs of the test files an implement run's ask may be granted automatically. |
