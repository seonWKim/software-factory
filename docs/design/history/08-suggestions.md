# History: 8. Operations: suggestions

Replaced decisions of [../08-suggestions.md](../08-suggestions.md), newest first.

- **Accepting a suggestion only stored the answer, and the suggest run wrote three kinds (automate, feedback, link)** (decision 2026-12-04, local-task-tk_022dfa9e; replaced 2026-12-10, local-task-tk_53668890 phase 1 of 3; the current decision is at the top of 08-suggestions.md). `suggestions.answer` set the state to accepted or dismissed and made nothing.
- **The suggest run read activity events only, and no events in the window meant no model call** (decision 2026-12-04, local-task-tk_022dfa9e phase 2 of 3; replaced 2026-12-04, local-task-tk_b2536a3e phase 3 of 3, by reading the window's page steps too, grouped into flows with a 5-minute gap, and making no model call only when neither events nor steps are left).
