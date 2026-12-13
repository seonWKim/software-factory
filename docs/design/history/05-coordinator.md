## History

- 2026-11-26 (local-task-tk_dd036ba7 phase 2), replaced 2026-12-13 (wi_ff60e406): owner answer 2 said the coordinator merges only tiers 1 and 2 (`MERGE_TIERS`), so `auto_merge_max_tier` could not allow tier 3 even set higher; and the coordinator was a cycle with no chat. Now tiers 1 to 3 by config, tier 4 never, and the owner talks to it in the Factory thread.
- 2026-11-26 (local-task-tk_dd036ba7 phase 2), replaced 2026-11-27 (local-task-tk_f8e0e9d6 phase 2 of 3): the Agent bullet said "One call per cycle": every due cycle called the agent, even with no item waiting for a merge, and stored no cost.
