# 04-pre-push-tests: History

- **A first failing check went straight to the fix step** (replaced 2026-12-12, wi_6cffaf26, by "One fix step, after one second try"). The bullet read "**One fix step.** A failing check gets one agent step in the same run", and the fix prompt said, when the whole test command failed, to "run the test files related to your change yourself to confirm, as file arguments, never the whole test command"; a narrowed test command was named whole. `flaky_tests` came from merge checks only.

- **Resolve and fix sessions ran the full check list** (replaced 2026-12-11, wi_f79a6b19, by "A resolve or fix session runs the type check and the related tests"). `prompts/resolve.md` filled `{{check_commands}}`, which includes the whole test command, and the fix step told the agent to run the failing command (the whole test command when that failed) and, for failing files outside the allowed paths, to "first run the full check list".

- **A full test run in a pre-push, merge or Stop check ran under a host test slot** (replaced 2026-12-12 by the same decision with interactive finish added as a holder). Interactive finish ran its full test command with no slot. The full text of the decision is in history/04-pre-push-gates.md.
