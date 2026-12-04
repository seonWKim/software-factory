# 8. Enterprise: context folders

**The chat reads the owner's context folders, listed in the top-level `contexts` key, through two read-only tools, `context_search` and `context_read`; triage and runs do not read them yet** (decision added 2026-12-04, phase 1 of 2 of local-task-tk_1a9e6d45; current; replaces none: before, the chat had no file tools and the config had no key for a folder outside the repo). Phase 2, a separate item, lets triage and runs read them.

- **The key.** `contexts` in `factory.config.json` is a list of `{ name, path, enabled }`; `enabled` defaults to `true`. A missing key means no contexts, and the chat answers as before. File only, read at startup (`FileConfig.contexts`, `Loaded.contexts`).
- **Load checks.** `contextsConfig` (`src/core/contexts.ts`) checks each entry with the rules of `extra_deny_paths` (`extraDenyPaths` in `src/core/extra-deny-paths.ts`, reused, not edited): the path is absolute or starts with `~/` (expanded), exists, is not `/` or the home folder, and overlaps (either way, symlinks resolved) none of the repo, the state folder or a sandbox deny path (`deny_paths`). A name must be given once; `enabled` must be a boolean. The checked path is the real one.
- **A refusal does not stop startup.** Unlike `extra_deny_paths`, a refused entry is logged by the loader (`console.warn`), naming the entry (`contexts[<i>] "<name>"`) and the reason, and stays off; startup goes on with the rest.
- **The runtime switch.** The owner-only setting `contexts_enabled` (`src/controller/settings/contexts-enabled.setting.ts`, in `OWNER_KEYS`) maps a context name to `true` or `false`; a name it does not list keeps its config `enabled`. `chat.send` reads it at each send (`enabledContexts`), so a switch needs no restart. It needs a reason as a new setting: the owner turns a folder off for a while without editing the config file.
- **The tools.** `contextTools(enabled, reader)` gives `context_search` and `context_read` over the enabled contexts only, both `read_only`, and none when no context is on. `context_search` (`query`, optional `context`) matches file paths and file text, case-insensitive, skips `.git/`, `node_modules/` and every hidden folder, follows no symlink, and answers at most 20 hits (`more` when it stopped). `context_read` (`context`, `path`) refuses a path that resolves outside its context, by `..` or a symlink (`outside_context`), and answers at most 16,000 characters (`truncated`, `total_chars` when cut).
- **No I/O in core.** Every read goes through a `ContextReader` (list, read, realpath); `compose.ts` binds it to node fs, tests pass a fake. The reader has no write method: nothing writes into a context folder.
- **Naming and egress.** `CHAT_SYSTEM` tells the model to name the context and the file's path; a reply that does not name a file `context_read` answered gets a `Source: <context>: <path>.` line. Every result passes the `tool_result` egress scan before the model sees it; a finding withholds the turn.
- Tests: `tests/contexts-config.test.ts`, `tests/chat-contexts.test.ts`.

## History

No earlier decision.
