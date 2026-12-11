# 4. Agents: scope gate, pre-push gates and sync before push

**A migration no longer covers `tests/state/contract-migrations.test.ts` (decision changed 2026-12-11, wi_7e5fbd53; replaces the 2026-11-25 table-list rule's file list, History).** `TABLE_LIST_FILES` (`src/shared/migration-stamps.ts`) holds `tests/store-contract.test.ts` (`DOMAIN_TABLES`) and `src/state/migrations/20261109T0900-state-drop-legacy-tables.migration.ts` (`RETIRED`), covered whenever an allowed path is a migration; `AGENTS.md` names only those two lists. Why: the contract-migrations test holds no table list, and covering it made every migration item share it, so the hold rule held 9 items on it. An item that needs it names it in `allowed_paths`.

**Test slot holds are recorded beside waits, and the slot writes both (decision changed 2026-12-11, wi_3197bb3d; replaces the store's wait row of wi_69af5a39 in [04-pre-push-tests.md](04-pre-push-tests.md), History).** Each ended wait and each ended grant (released, or lost when a renewal finds the slot gone) is one append-only `worker_test_slot_waits` row: `what` (`hold` or `wait`), run, attempt, kind, round (`stop`, `pre_push` or `merge_check`), ms (`waited_ms`), start, end and the cap read at its take. `TestSlot` writes it (`recordTestSlotUse`, insert-or-ignore on run, attempt, what, round and start), so a second release or a release after a loss adds nothing; the runner passes the run and round. `listTestSlotUse(from, to)` reads them newest first, for the Efficiency range (24h/7d/30d/90d, a later item). Why: measure slot use and checks vs the agent turn. Additive migration, no backfill.

**Triage keeps a planned test file's name (decision changed 2026-12-10, #1024; replaces the swap to the closest file, History).** `swapTestFiles` skips `new_files`. Another missing `tests/` path in `allowed_paths` or `files_to_change` with a `closestTestFile` keeps its name, with one decision: "no, create the file" (default) or "yes, edit the existing file" (it joins `extra_paths`, `done_when`). Not a done-check file.

**A failed check names its failing tests from the whole output (decision changed 2026-12-10; replaces names read from the tail; History).** `runChecks` fills `failing_tests` from the redacted output before `cutTail` (at most 10, each with its first assertion line, cut at 300 characters). `failingTestsAndSuites` knows vitest `FAIL`, Gradle `FAILED`, TAP `not ok` and node `✖` lines, a `✖` only with node's `(1.2ms)` duration (not ESLint's `✖ 3 problems`). The fix step lists them before the tail; conflict-ask and merge check read them.

The pre-push gate order, one topic file per area:

1. The agent step: [04-pre-push-agent-gates.md](04-pre-push-agent-gates.md) holds the Stop check and its limit, the gate hooks, the diff budget during the agent step and the already-done outcome.
2. Sync before push, then the scope gate, the size gate and the floor check, and the resolve run's gates: [04-pre-push-merge-gates.md](04-pre-push-merge-gates.md).
3. The repo's checks before the push, and the test tiers, test slots, UI check at merge and done-when checks: [04-pre-push-tests.md](04-pre-push-tests.md).

Replaced: frozen history/04-pre-push-gates.md; new ones in history/04-pre-push-gates/
