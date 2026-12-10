# 4. Agents: scope gate, pre-push gates and sync before push

The pre-push gate order, one topic file per area:

1. The agent step: [04-pre-push-agent-gates.md](04-pre-push-agent-gates.md) holds the Stop check and its limit, the gate hooks, the diff budget during the agent step and the already-done outcome.
2. Sync before push, then the scope gate, the size gate and the floor check, and the resolve run's gates: [04-pre-push-merge-gates.md](04-pre-push-merge-gates.md).
3. The repo's checks before the push, the in-run grant of failing test files outside `allowed_paths` (current decision, 2026-12-05, wi_d8a84eb2: granted inside the run, no retry run; the retry rule it replaced is in history/04-pre-push-gates.md), and the test tiers, test slots, UI check at merge and done-when checks: [04-pre-push-tests.md](04-pre-push-tests.md).

Replaced: frozen history/04-pre-push-gates.md; new ones in history/04-pre-push-gates/
