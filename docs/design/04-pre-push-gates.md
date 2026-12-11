# 4. Agents: scope gate, pre-push gates and sync before push

**Triage keeps a planned test file's name (decision changed 2026-12-10, #1024; replaces the swap to the closest file, History).** `swapTestFiles` skips `new_files`. Another missing `tests/` path in `allowed_paths` or `files_to_change` with a `closestTestFile` keeps its name, with one decision: "no, create the file" (default) or "yes, edit the existing file" (it joins `extra_paths`, `done_when`). Not a done-check file.

The pre-push gate order, one topic file per area:

1. The agent step: [04-pre-push-agent-gates.md](04-pre-push-agent-gates.md) holds the Stop check and its limit, the gate hooks, the diff budget during the agent step and the already-done outcome.
2. Sync before push, then the scope gate, the size gate and the floor check, and the resolve run's gates: [04-pre-push-merge-gates.md](04-pre-push-merge-gates.md).
3. The repo's checks before the push, and the test tiers, test slots, UI check at merge and done-when checks: [04-pre-push-tests.md](04-pre-push-tests.md).

Replaced: frozen history/04-pre-push-gates.md; new ones in history/04-pre-push-gates/
