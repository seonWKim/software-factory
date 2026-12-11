# Work item wi_c49f8bfac7f34ba7a51558d4131086a8

Source: local task (no PR)

## Problem

The implement run's post-agent step is unbounded, and its bundle scan skips merge commits. Bound the post-agent checks, scan the full tree diff including merge commits (G5), and keep the event-driven topic file under its size cap. The branch was merged with `origin/main` twice (runs resolved the conflicts in `src/worker/runs/implement/implement.run.ts`); the resolved merges must keep both sides' changes.

## Done criteria
- The post-agent checks of an implement run are bounded by a timeout
- The post-agent bundle scan covers the full tree diff, merge commits included
- The conflicts with main are resolved without losing either side's change

## Desired output

The merged diff of the item against the first parent of its merge into main.

## Allowed paths (do not change files outside these)
- src/worker/runs/implement/
- tests/implement-post-agent-timeout.test.ts
- tests/implement-run-timeouts.test.ts
- tests/worker-crash-resume.test.ts
- docs/design/10-event-driven.md
- docs/design/history/10-event-driven.md
