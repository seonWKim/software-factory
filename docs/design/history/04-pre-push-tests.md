# 04-pre-push-tests: History

- **Resolve and fix sessions ran the full check list** (replaced 2026-12-11, wi_f79a6b19, by "A resolve or fix session runs the type check and the related tests"). `prompts/resolve.md` filled `{{check_commands}}`, which includes the whole test command, and the fix step told the agent to run the failing command (the whole test command when that failed) and, for failing files outside the allowed paths, to "first run the full check list".
