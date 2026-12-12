## History

- **A clash or a red batch came back with every moved base** (decision changed 2026-12-12, wi_d779407a; changes "The
  merge queue"). Before: "waiting entries are checked as one batch", with no look at migration file names and no
  memory of a red batch: a timestamp clash showed only as a red batch check, the batch was split, and a base that moved
  put every entry back to `queued`, so the same full batch ran again. On 2026-12-12 wi_6dfb84ca's timestamp
  20261212T1000 was already on main; every batch failed the naming test and five finished items waited about two
  hours. Now a clash leaves before any check, and an entry of a red batch is checked alone before it is batched again.
- **How a red check's failing tests are read** (moved here from "The merge queue" on 2026-12-12, wi_d779407a, size cap;
  no decision changed). Vitest `file > name`, Gradle `<class> > <method>`, a suite that failed before its tests
  `file > (suite failed): <first error line>`, in output order, at most 10. The rerun's file list reads failed vitest
  tests only; with none, a failure naming Gradle tests reruns only their classes once, one `--tests <class>` each, and
  a passing rerun lists them in `flaky_tests`. The CI-log parser stays vitest-only.
- **A passed check was redone on any moved base** (decision changed 2026-12-11, wi_af4124eb; changes "The merge queue").
  Before: a base that moved after an entry's check passed (a hand push, a merge outside the queue) was found at the
  landing, which sent the entry and every entry checked with it back to be checked, whatever the move changed; the
  restart on a moved base (2026-12-06, wi_d92f558f) did the same for a checking entry. 4 of 22 items were checked 2 or
  3 times, the worst 213 minutes in 3 checks (host-load note, 2026-12-06). Now a passed entry keeps its result when
  the new base commits cannot reach its tests; a checking entry keeps the restart.
- **The base push carry-over** (moved here from "The base push" on 2026-12-11, wi_af4124eb, size cap; no decision
  changed). The `outbound_base_pushes` table and the outbox step's base push step are gone from the code; the table
  stays until the contract migration `20261109T1215-outbound-drop-base-pushes` drops it (`migrate --contract`). A row
  still pending there at the upgrade becomes the `push_base` action the merge would have stored, under its key, to the
  `local` host's base push destination (`git:local:<base>:push`, `20261109T1200-outbound-carry-base-pushes`; a
  migration knows no host id), which every controller flushes.
- **`/reject` on the contract checkpoint** (decision changed 2026-12-11; changes "The checkpoint"). Before: `/reject` kept every table and left the checkpoint pending, so it asked again on every read until the owner approved. Now the rejected ids are stored and the checkpoint stays quiet until a new contract migration lands.
- **One merge-check run per queue entry** (decision changed 2026-12-11, wi_90fde541; changes "The merge queue").
  Before: each entry had its own run, merging the entries ahead and itself; a conflict or red ended that one run, the
  queue landed only the head and rebuilt the entries behind it, so five waiting items cost five or more full test runs
  (122 checks in 7 days, about 10 minutes each, 8 red, throughput review 2026-12-05), and the speculative depth ran
  several of them at once without sharing the test run. Now two or more waiting entries share one batch run.
- **A check ran to the end on a moved base** (decision changed 2026-12-06, wi_d92f558f; changes "The merge queue").
  Before: a check stored no base while it ran (`base_sha` was written only with its green result), so a base that
  moved meanwhile was found only at the landing, after the full check, which then sent the entry back to be checked
  again; on 2026-12-05 a hand push 2 min into a 2-hour check wasted the whole check.
- **Legacy code moved into its component only when rewritten** (decision changed 2026-12-05, owner goal; changes the
  2026-11-08 rule). Before: `src/core/`, `src/impl/` and `src/interfaces/` stayed where they were until the
  milestone that rebuilt them (inbound M4, controller M5, worker M6, outbound M7, identity and guards M9), to avoid
  rewriting every import twice; 299 `component-imports-legacy` imports were left when those milestones had shipped.
  - Log (`component-imports-legacy`), 2026-12-05, moved here from the topic file on 2026-12-11 (wi_90fde541, size cap):
    299 → 125 by moving what components import from legacy files:
    `core/types`, the guard, model, runner, forge, source and store contracts, and pure helpers → `shared/`; tool
    bodies → `worker/tools/`, `triage-pins` and `runFailureDetail` → `worker/`. Whole files moved: `diff-gate`,
    `pre-push`, `command-table`, `command-specs`, `phase`, `status-label`, `given-values`, `spec-comment`, `hash`.
    `core/commands.ts` is only the units' re-export hub. `runChecks` → `shared/run-checks.ts` (the worker and the
    controller both run checks). Gated code keeps its owner-only path (`PROTECTED_PATHS` lists each moved file).
    Stays in core: `PROTECTED_PATHS` and the gate path helpers (they name vendor paths), `LiveSettings` (needs
    `core/log` and the components' setting parsers), test selection, and code typed by `FactoryStore` (it goes when FactoryStore is deleted). Owner decision: composition root (`compose`,
    `setup`, `load-config`, `plugins`, `ui/*` pairs of `cli/`).
- **A contract waited 14 days and `--waive-wait` was the only bypass** (decision changed 2026-12-07; changes "One contract
  migration copies missing `legacy_*` rows"). Before: `--contract` applied a contract only when every `after` migration
  was applied at least `CONTRACT_MIN_DAYS` (14) days earlier, and `--contract --waive-wait` (also with `--dry-run`) skipped
  that age check, printing `waived the 14-day wait for <id> (applied N days ago)`; nothing asked the owner when a drop was
  ready. Now a pending contract is a Needs-you checkpoint and `/approve` (`migrate.contract`) runs it at any age.
- **The contract wait had no override** (decision changed 2026-12-05, owner approval to drop the `legacy_*` tables
  before 2026-12-09; changes "One contract migration copies missing `legacy_*` rows"). Before: `--contract` applied a
  contract only when every `after` migration was applied at least `CONTRACT_MIN_DAYS` (14) days earlier, with no way
  for the owner to run it sooner. Now `--waive-wait` skips that age check only.
- **`failing_tests` read vitest lines only** (decision changed 2026-12-01, wi_51b0bb50; changes "The merge queue").
  Before: only vitest `FAIL  <file> > <name>` lines were parsed, so a failing `./gradlew test` gave `failing_tests: []`,
  no flaky rerun (a failure naming no test file returned at once) and an implement prompt with the command and its exit
  text only.
- **`failing_tests` listed failed tests only** (decision changed 2026-11-23, wi_971653ce follow-up; changes "The merge
  queue"). Before: a vitest file that failed before its tests ran (` FAIL  <file> [ <file> ]`) was not listed, so the
  `merge_check_failed` detail held `failing_tests: []` and the implement prompt fell back to the command and its exit text.
- **One generated `schema/sqlite.sql`** (decision changed 2026-11-22, issue #754). Before: the snapshot of a fresh
  migration was a single file with every table and index, `schema/sqlite.sql`, and the path companions added it to
  every item that touched a migration or `src/impl/store/sqlite/schema.ts`. Now it is one file per owner prefix
  under `schema/sqlite/`.
- **A run journaled by another code_version failed `not_resumable`** (decision changed 2026-11-21, issue #718;
  changes the 2026-11-09 "Resume across a deploy" rule under "Claims still go through the store's `claimRun`").
  Before: a run the store leased whose journal held a succeeded step from another `code_version` was refused by
  `adopt` and failed `not_resumable` (infra), as did a run whose lease was lost before `adopt` held it; its retry
  was a new run with a new journal. Six runs failed this way with finished agent work (the improver's pattern; the
  resume attempt itself was not in the evidence).
- **Legacy contract checks and copies before it drops** (decision changed 2026-11-15). Before: two contract
  migrations, `20261109T0900-state-drop-legacy-tables` (M1's `legacy_*`) and
  `20261109T0901-inbound-drop-legacy-commands` (M4's), dropped their tables without checking that each row was in
  its current table, missed the change-ref rebuild's two legacy tables, and `--contract` had no dry run; the table
  docs and `HIDDEN_COLUMNS` listed every `legacy_*` copy.
- **Current text names SQLite only** (decision changed 2026-11-11, issue #567). Before: the current decisions named MySQL beside SQLite in schema changes (MySQL steps up to `0041` in `migrations/mysql/`, applied by `npm run migrate`), backups, renames, contract migrations, rehearsal (a snapshot into `<database>_rehearsal`), the worker-crash and bus contract tests, the sql bus (enterprise: MySQL), the seq cursors (MySQL assigns AUTO_INCREMENT at insert, not at commit, so a reader's `seq > cursor` could pass a lower seq whose transaction commits later), `insertOrSkip` (a plain INSERT whose duplicate-key error was caught on MySQL), the topic tables an enterprise MySQL user needed no DDL rights for, and the merge-queue id length that fits MySQL's key.
- **Implement post-agent work had no step budget** (decision changed 2026-12-05, wi_c49f8bfa; changes "Named
  timeouts per run kind"). Before: only the implement kind's `run-agent` step had a limit (two hours, its comment
  saying it held the pack checks too); the base sync, the before_finish pack checks, the pre-push gates, the
  pre-push checks and their fix turns ran after it, outside any named step, so only the run's seven-day
  `deadline_at` bounded them, checked when the next step (`record-handoffs`) started.
- **Implement run-agent step budget** (decision changed 2026-11-13, issue #671). Before: the implement kind's
  `run-agent` step had the shared `start_to_close` of one hour per step (above the agent's own `run_timeout_ms`,
  which fires first); warm-up plus agent could pass one hour, so the step failed `start_to_close`.
- **Slack commands carry passports** (decision changed 2026-11-09, issue #479). Before: inbound minted passports
  only for command rows; a Slack command's stream record was relayed with none, so the controller decided it with
  the auth plugin alone.
- **Outbound review fixes** (decisions changed 2026-11-09). Before: a join updated the open batch with no state
  check and no claim-token move, so an intent joined between a flush's read and its claim ended in a sent batch
  unsent (finding 1); git destinations named `os.hostname()` (from the replica id, `local` with none), and a
  controller with a replica id, which compose always set, flushed only its own hostname's, so the carried base
  pushes on `git:local:` were never sent and a changed hostname orphaned pending git writes (findings 2, 5); a base
  push shared `git:<host>:<base>` with the merges, so a failing push held every later landing (finding 3); a PR or
  push delivered while the run's result was decided was missed and the item stayed `pr_pending` (finding 4); a
  retried delivery retried forever, holding its destination with only a warning (finding 6); a base that moved
  during a local merge came back `refused` and removed the entry (finding 7).
- **Merging a local change** (decision changed 2026-11-08, RFC 0015 M8). Before: `factory merge` and auto mode
  merged at once in the controller's sandbox, running the install command and the checks on the merge commit; two
  changes approved together were each checked against the base alone (05-sources.md "Merge").
- **Merge queue depth and time limit** (decision changed 2026-11-08, M8 leftovers). Before: depth 1 only (one
  check out at a time, the queue row's `idle → checking` move as the lock), and a stuck check waited for its run's
  own timeouts and the reaper, since units could not emit a bus message.
- **A merged result that fails its checks** (decision changed 2026-11-16). Before: the `merge-check` run's red
  result held only the command, its exit text and the SHAs; the entry left with a reason naming only the command
  ("fix it on the branch and run the merge again"), and the item stayed at REVIEW / merge_pending with no run queued
  until a person sent `/revise` or merged again.
- **Merge queue crash safety and the landed tree** (decision changed 2026-11-09, controller review fixes). Before:
  a throw or restart while the head landed left the queue `merging` for good; a crash between the move to checking
  and the run left an entry checking with no run or timer; a stale check's result could pass a rebuilt entry; the
  branch's current head landed, not the head that was checked; an automatic entry landed after auto mode was turned
  off; the time limit left out retry backoff; red main ran inside the landing; a `paused` state existed that nothing
  could set; the queue id was `mq:<project>:<base>` (too long for MySQL's key with a long project key).
- **The landing as an outbound delivery** (decision changed 2026-11-09, RFC 0015 M7/M8). Before: the landing called
  `LocalMergeUnit.land`, which merged in the controller's sandbox inline and closed the item in the same step, and
  gave the queue back in a `finally`; the base push was an `outbound_base_pushes` row written in the close
  transition and pushed by the outbox step's base push step (claim, backoff of its own).
- **Table names and schema steps** (decision changed 2026-11-08, RFC 0015 M1). Before: unprefixed tables shared
  by every part of the code, schema changes appended to SQLite's numbered list and to `migrations/mysql/`
  (still in force for steps up to `0041`, see 05-coordination.md "MySQL schema steps").
- **CLI commands** (decision changed 2026-11-08, RFC 0015 M2). Before: `src/main.ts` held one `switch` case per
  command and one hand-written help text.
- **Plugin discovery root** (decision changed 2026-11-08, RFC 0015 M2). Before: only `src/impl/` was walked.
- **Passports on commands and runs** (decision changed 2026-11-08, RFC 0015 M9 wiring). Before: every message
  had `passport_id` null, and no run held a passport.
- **Takeover and the worker's waits** (decision changed 2026-11-08, M6 leftovers). Before: the engine had its own
  `reaper` tick (take a run over in place, fail runs past their deadline), not attached in the worker, beside the
  controller's reaper that requeued; and the runner's waits slept on the injected Clock in `while` loops.
- **Contract migrations** (decision changed 2026-11-09, RFC 0015 M11). Before: the runner applied every pending
  migration, a contract one too, on open (SQLite) and on `npm run migrate` (MySQL); none was written yet.
- **Outbound's passport** (decision changed 2026-11-09, RFC 0015 M7 rest / M9). Before: outbound delivered under no
  passport and `DeliveryCompleted` carried `passport_id` null.
- **Resume across a deploy** (decision changed 2026-11-09, worker review finding 4). Before: any journal row, a
  failed one included, made a run journaled by another `code_version` fail `not_resumable`, so a paused or
  network-requeued run lost its WIP on every deploy.
- **Stopping a timed-out step** (decision changed 2026-11-09, worker review finding 3). Before: a step timeout or
  the run deadline rejected the step but no run kind passed the step's signal to its work, so the agent kept
  running (and spending) in a folder the runner had already removed, beside the retry's agent.
- **An interrupted agent step starts a new session** (decision changed 2026-11-09, worker review finding 2). Before:
  the implement and review agent steps saved the session id as the step's partial result, and implement resumed it
  when this host's runner still had it. A network requeue or a restart gives the retry a new folder, so the agent
  was resumed in an empty folder and told its earlier work was there. A pause still resumes its session, in the
  folder it kept.
- **`hooks` on a shared store** (changed 2026-11-09, runtime review M1). Before: `hooks` was PR-only but not a
  reviewed key, so a MySQL replica started with its own `--config` took `hooks` from that file; `hooks: []` there
  skipped the owner's `before_merge` veto whenever that replica landed the merge queue.
- Decision changed 2026-11-12 (issue #646): the generated table list is `schema/sqlite.sql` only; the unread `schema/mysql.sql` snapshot is deleted.
- Decision changed 2026-12-10 (wi_7f6caf83): a change enters the merge queue only as an item that a review or a worker run set to merge_pending; a branch built by hand had no item and was pushed to the base directly. Now `factory land <branch>` stores that item and the land unit enters it.
- Earlier changes to the merge queue decision, moved from the topic file's header: 2026-12-01, a failed Gradle test counts in `failing_tests` and gets the flaky rerun; 2026-11-23, a failed suite counts in `failing_tests`; 2026-11-16, a merged result that fails its checks is sent back to implement; 2026-11-09, the landing is an outbound delivery.
- Not built yet in the merge queue (moved from the topic file 2026-12-10): a `paused` state (dropped until a command needs it; neither this design nor the RFC names one), cancelling a removed entry's queued check run (its result changes nothing; it only uses a worker), batches with bisect and partitions; the `github-change` merge delivery (the factory merges no PR today; a person merges it on the forge).
- Decision changed 2026-12-12 (issue #1068): the contract checkpoint row's text. Before: one sentence with the migration id, every table with its row count, the archive note, the window end and a 14-day proposal, with the command `/approve or /reject, or factory migrate --contract` and no button; `factory status` never saw it.
