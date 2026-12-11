# Implement prompt: test per part, edit with Edit

Change: `prompts/implement.md` Rules list gains two bullets: run the related tests once per finished part (the Stop hook runs them too), and edit files with the Edit tool, not Python or heredoc shell commands.

## Baseline (last 48 h, before the change)

- Test commands per session: median 7, 75th percentile 16, 267 total.
- Edits through Python/heredoc shell commands: 211. Edits with the Edit tool: 9.
- Longest quarter of sessions: 39+ turns and 2.4M+ tokens (max 86 turns, 8.3M).

## After (measure once 20 runs have finished)

- Test commands per session: median ?, 75th percentile ?
- Edits through Python/heredoc shell commands: ?. Edits with the Edit tool: ?
- Longest quarter of sessions: ? turns and ? tokens (max ? turns, ?).
