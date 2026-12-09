# Improvements

How we make the factory faster and cheaper, and a log of what we changed. The factory is a big system, so we apply this method all the time, not once: the `gongbang-developer` agent (`.claude/agents/gongbang-developer.md`) runs it on a schedule, and the coordinator session runs it whenever something feels slow.

## The method: idea → measure → improve → verify

1. **Idea.** Start from a symptom you can see (slow test runs, high load, long waits), not from a fix. Write down every possible cause, then rank them. A cause you only suspect is a hypothesis, not a finding.
2. **Measure.** Before you change anything, measure: a number for the symptom (the baseline) and a number per suspected cause.
   - Group CPU by program name, not by guess.
   - Count files, runs, tokens and minutes.
   - Record the command you used, so the after-measurement uses the same one.
   - Drop any cause the numbers don't support, even if it was the first idea.
3. **Improve.** Fix the largest measured cause first, at its source, with the smallest change.
   - Prefer a switch between the old and new behavior (a plugin or a setting) over replacing it, so it can be reverted.
   - Add a test that fails without the fix.
   - Clean up the leftovers the cause produced, using the factory's own tools (`factory cleanup`) before deleting anything by hand.
4. **Verify.** Re-run the same measurement after the change lands, then again after 7 days. Keep the change only if the number moved and no quality signal got worse (test results, review pass rate, reverts). Write the before and after numbers into the case file.
5. **Record.** Add one line to the log below, and a case file in `docs/improvements/` with the numbers and the commands.

Rules learned on the way:
- **Measure who uses the CPU before blaming a process.** On 2026-12-06 the suspect (a Java app) used 7 seconds of CPU; the real cost was file churn.
- **Silence is not a hang.** Before stopping a quiet run, check whether its child processes still use CPU.
- **Stay in scope.** Measure and change only this repository. Load from other projects is an outside condition to note, not to fix.
- **Prefer general mechanisms over one-off fixes.** For example: a pool of run folders instead of deleting folders faster, and a shared temp-folder helper instead of fixing tests one by one.

## Ideas to measure

Symptoms seen but not yet measured. Each becomes a case once its baseline is taken.

- 2026-12-06, wide allowed paths cause false holds. An item's allowed paths can be much wider than its diff (61a91f27 changed 2 lines in one file, but its paths named dozens of test files). Every running item touching those files held it, for hours. Measure: for holds in `controller_claim_decisions`, the share whose overlap lies in files the holder or the held item never changes.
- 2026-12-06, hub changes time out the 40-minute Stop check under load. Three runs failed this way today (61a91f27 twice, 7359cd82). Measure: `stop_check_timed_out` failures per week, and how many had a hub in the diff. Planned fix: the `src/compose.ts` split (767647b1), not a gate change (owner).

## Log

One line per improvement, newest first. The case file holds the numbers.

- 2026-12-06: worker cap 5 → 2. More merged at 2 than at 5: implement success 40% → 65%, Stop-check timeouts 4 → 0, 11 merged in 5.5 h vs 9 in 6 h. The limit moved to spec approvals and waiting; 8 follow-up items filed. Owner's decision: 2 for a single project; the factory-wide `workers` stays 5 in factory.config.json; per-project limit filed. [case](improvements/2026-12-06-workers-2.md)
- 2026-12-06: swap. `fseventsd` had grown to 61 GB and filled swap (51 GB, load 46); a restart took swap to 4.5 GB and load to 19. VS Code watcher exclusions added, worker cap 5 → 3, swap alarm filed (d8c81bbe). [case](improvements/2026-12-06-swap.md)

- 2026-12-06: test prune. 144 tests and 6 files removed in four classes (out of date, stale, duplicate, no value). The gain is maintenance, not speed: about 25 s of an 18-minute run. Review coverage was partial. [case](improvements/2026-12-06-test-prune.md)
- 2026-12-06: host load and file churn. Spotlight exclusions, run-folder pool, agent-home and test-temp cleanup, full suite every 10 merges. Load average from 60–85 to 35. [case](improvements/2026-12-06-host-load.md)
