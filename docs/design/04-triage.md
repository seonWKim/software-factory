# 4. Agents: triage paths and companions

**A spec whose paths are all in read-only context folders closes at triage** (decision changed 2026-12-16, wi_1293e937; see History). Right after the spec merge and before the tier floor, `brainFolderOnly(paths, contexts)` (`src/shared/context-paths.ts`) checks `allowed_paths` plus `files_to_change`: true only when every path's first folder is a configured context's name (`contexts` in the config). No paths or no `contexts` key: false, triage runs as before. When true, the item ends CLOSED with `close_reason` `brain_folder_readonly`, `blocked_on` none, no implement run queued, and the spec comment says it needs the owner by hand, names the folder and holds the plan. One path outside every context keeps the item going. Items already triaged are not changed (no backfill). Why: 11 items were pushed back by the owner because the factory cannot write the notes folder.

**A re-triage keeps the paths granted before it (decision changed 2026-12-13, wi_92ad1a38; replaces "a new spec's `allowed_paths` replace the item's", see History).** Right after `parseTriage`, the triage case adds to the spec's `allowed_paths` every path an earlier state change of the item lists in `added_paths` and the new spec does not cover (`keptGrants`, `src/controller/units/run-results/auto-grant.ts`; `isCovered`), in grant order, each once. Every grant counts: `/paths`, `/retry +paths`, `/approve +paths`, `/resolve +paths`, the automatic grants and the in-run grant. The merge comes before the tier floor, so a kept path under a floor raises the tier. The spec comment names them on one line under Files, "Kept from the owner's grants:", and has no such line when none is kept. Items already triaged are not changed (no backfill), and a re-triage cannot drop a grant on purpose. Why: the owner had to grant the same paths again after each re-triage (wi_2064cd6a).

**A new migration is named by slug with `<stamp>`; a taken timestamp moves to the next free minute** (decision changed 2026-11-25; current): moved to History, unchanged, for the size cap.

**A dependency stated in the request is proposed as "Depends on wi_X? yes/no"** (decision changed 2026-11-20; current): moved to History, unchanged, for the size cap.

**Generated files, shrinking ratchet lists and asserting tests need no stop** (decision changed 2026-11-16; current): its text moved to History, unchanged, to keep this file under its size cap.

**Triage refuses `.claude/` paths, owner-only** (decision changed 2026-11-15; current): moved to History, unchanged, for the size cap.

**Decisions are questions with a reason, a default and options** (decision changed 2026-11-10, issue #526; current): moved to History, unchanged, for the size cap.

**Owner defaults and applied defaults** (decided 2026-11-07, issue #315; current): moved to History, unchanged, for the size cap.

- Split out on 2026-12-13, with no decision changed: [04-companions.md](04-companions.md) (`@companion-of`, `path_companions` and the built-in companion rules).
- Split out on 2026-12-16, with no decision changed: [04-triage-pins.md](04-triage-pins.md) (pinned src/ and test paths), [04-triage-checks.md](04-triage-checks.md) (spec checks, `done_checks`), [04-triage-decisions.md](04-triage-decisions.md) (option paths, `closes_item`).
- Replaced decisions of this topic: [history/04-triage.md](history/04-triage.md).
