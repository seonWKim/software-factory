# 08-contexts

## History

- **A secret in a context file or a log line withheld the whole turn or line, after the file was searched and cut** (until 2026-12-12; replaced by the decision on secrets at the top of 08-contexts.md). Before: only the configured values as written and six token formats were found, a token cut at the 16,000th character left its first half, a search matched the text of a secret, a file outside the context answered `outside_context`, and only `.env` names were denied, in small letters, in the factory context alone.
- **A missing `contexts` key meant no contexts, and `compose.ts` bound the one reader to node fs** (until 2026-12-12, RFC 0028 P4, wi_5a15722e; replaced by the built-in `factory` context decision at the top of 08-contexts.md). Before: with no key the chat had no context tools, and nothing it read went through git or a deny check of its own; a context folder could hold a `.env` file that `context_read` would answer (the chat's `tool_result` scan was the only guard).
- **The `contexts` key was file only, read at startup** (until 2026-12-04, phase 2 of 2 of local-task-tk_1a9e6d45; replaced by the runtime list decision at the top of 08-contexts.md). Before: the folders came only from `factory.config.json`; a change needed a config edit and a restart, and the owner's only runtime control was the `contexts_enabled` switch.
