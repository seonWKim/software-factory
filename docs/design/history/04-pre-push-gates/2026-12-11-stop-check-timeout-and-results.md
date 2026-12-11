# History of 04-pre-push-gates: Stop check timeout and stored results

- **A Stop check past its limit failed the run as a task failure, and every Stop check ran the check list** (decision changed 2026-12-11, wi_cae65d84, "A Stop check past its limit is an infra failure" and "A finished Stop check is stored per head commit").
- Before: the runner failed the run with the `stop_check_timed_out` detail, and the worker threw `agent_failed` with `infra` false, so `failureClass` read a task failure: it counted toward `max_attempts` and could trigger the `repeated_failure` hold. No Stop check result was stored, so a resume or the fix step on the same head commit ran the whole check list again (one run was resumed 15 times, each rerunning a 40-minute check).
- Now: the timeout is the infra failure `stop_check_timed_out`, and a finished check is stored per work item, head commit and check list and reused on a clean, unchanged head.
