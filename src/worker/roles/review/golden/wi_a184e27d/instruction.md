# Work item wi_a184e27d7ca9418597cc04115e80288b

Source: local:local-task-tk_acab3b91-ae80-4e02-aa5d-c9bbbcca76b2

## Problem

When an item makes a ratcheted file smaller, the architecture check fails with fell_but_list_not_lowered until the agent edits the exact count in the known-violations list (countDrift in tests/architecture/lib.ts). The implement and resolve prompts say that edit is allowed, but the review prompt does not, so reviewers flag it as outside the allowed paths or flag a count that is off by one. In the last 10 hours this caused 2 of the 4 items that needed extra implement rounds, about 20 minutes per extra round. The fix: the implement run's pre-push check list runs in shrink mode, which lowers the shrunk entries to their real count, and the lowering is committed with the item's change. The pre-push checks run in src/worker/runs/implement/implement.run.ts (checksBeforePush), and the check environment is built in src/worker/runner.ts (runCheckList). The review prompt treats such shrinks as allowed. A grown count still fails. The pre-push check list uses SF_RATCHET_SHRINK=1 as its environment. tests/pre-push-checks.test.ts asserts that every check command's env is in an allowed set (PATH, HOME, GIT_CONFIG_GLOBAL, SF_WORKER_INDEX, SF_TEST_WORKERS). SF_RATCHET_SHRINK must join that set, so that test is in scope as well.

Owner answer 1 (binding, kept verbatim): "Should the factory also lower shrunk counts before a resolve run pushes?" Answer: implement only (the default, accepted). The resolve run is out of scope.

Given values
- Check: countDrift, fell_but_list_not_lowered (tests/architecture/lib.ts)
- Lists: tests/architecture/known-violations/*.json
- Prompts: prompts/implement.md, prompts/resolve.md, prompts/review.md
- Items: wi_ab5edf85 (3 rounds), wi_88435e43 (3 rounds)
- Env variable: SF_RATCHET_SHRINK=1
- Test command: npm test

## Done criteria
- A test shows an implement run whose change shrinks a listed object count gets that entry lowered to the real count and committed before push, with no agent edit to the list.
- A test shows a count that grew still fails: the check reports grew, the list is not raised, and the run ends checks_failed with nothing pushed.
- A test shows shrink mode never raises a value and never adds a key, and that an entry whose count fell to 0 is removed.
- A test shows a name-list entry that is no longer found is removed, and nothing else in the list changes.
- A test shows that without SF_RATCHET_SHRINK=1 the check still fails with fell_but_list_not_lowered as today.
- A test shows the lowering commit goes through the scope, size and floor gates again before push, and a failing gate pushes nothing.
- A test shows that when nothing changed in the known-violations lists, no commit is made.
- tests/pre-push-checks.test.ts allows SF_RATCHET_SHRINK in the check-command env set, and the other allowed keys are unchanged.
- prompts/review.md names the known-violations exception with the same wording as prompts/implement.md and says a shrink is never a finding; tests/prompts.test.ts checks it.
- docs/design/04-pre-push-gates.md states the current decision first (the factory lowers shrunk counts before push; growth still fails) and names SF_RATCHET_SHRINK; the replaced decision is a line in docs/design/history/04-pre-push-gates.md.
- npm run typecheck and npm test pass.

## Desired output

1. tests/architecture/lib.ts: a shrink mode turned on by SF_RATCHET_SHRINK=1. In that mode, ratchet and ratchetCounts rewrite a known-violations list only to lower it. An object entry whose count fell is set to the real count, and removed when the real count is 0. A name-list entry that is no longer found is removed. The mode never raises a value and never adds a key. Without the variable, behaviour is unchanged, and SF_RATCHET_UPDATE keeps its meaning.
2. src/worker/runner.ts: runCheckList takes an optional env, merged into the check env.
3. src/worker/runs/implement/implement.run.ts: the pre-push check list runs with SF_RATCHET_SHRINK=1. When the list passes, changes under tests/architecture/known-violations/ are committed alone, and the pre-push gates (scope, size, floor) run again on the final diff before any push. When nothing changed, no commit is made. When the list fails, nothing is committed.
4. tests/pre-push-checks.test.ts: SF_RATCHET_SHRINK is added to the allowed check-command env set.
5. prompts/review.md: one sentence that names the exception the same way prompts/implement.md does, and says a shrink of a known-violations list is never a finding.
6. docs/design/04-pre-push-gates.md: the pre-push checks section gets the current decision and names SF_RATCHET_SHRINK. The replaced decision goes to docs/design/history/04-pre-push-gates.md. The index docs/design.md is not changed.

## Scope

In scope:
- Shrink mode in tests/architecture/lib.ts, turned on by SF_RATCHET_SHRINK=1
- Passing an optional env option through runCheckList in src/worker/runner.ts
- The implement run's pre-push check list: lowering, the commit of known-violations changes, and the gates run again
- Adding SF_RATCHET_SHRINK to the allowed check-command env set in tests/pre-push-checks.test.ts
- The review prompt sentence in prompts/review.md
- Tests for each of the above
- The pre-push topic file docs/design/04-pre-push-gates.md and its history file

Out of scope:
- The resolve run (owner answer 1: implement only)
- The update run's checks
- Changing the existing values in tests/architecture/known-violations/*.json
- Checking a count raised in a commit against the base branch's value
- The agent prompts implement.md and resolve.md (their wording stays as it is)
- The auto-grant note in src/controller/units/run-results/auto-grant.ts
- Changing the index docs/design.md

## Allowed paths (do not change files outside these)
- tests/architecture/lib.ts
- tests/architecture/ratchet-shrink.test.ts
- src/worker/runner.ts
- src/worker/runs/implement/implement.run.ts
- tests/implement-ratchet.test.ts
- prompts/review.md
- tests/prompts.test.ts
- tests/pre-push-checks.test.ts
- docs/design/04-pre-push-gates.md
- docs/design/history/04-pre-push-gates.md
- tests/runner.test.ts
- tests/implement.test.ts
- docs/design.md