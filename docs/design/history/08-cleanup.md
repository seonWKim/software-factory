## History

- **Run homes were never removed** (decision changed 2026-12-06, "A run's agent home and gate hook folder go when the run's stored status is final"). Before: the claude-code runner made `<state>/agents/homes/<run id>` for every run and nothing removed it; only the gate hook folder was removed when its call ended, so a crash left it too. The closed-item cleanup (2026-11-23) covered run folders, branches, processes and agent temp folders, not homes.
