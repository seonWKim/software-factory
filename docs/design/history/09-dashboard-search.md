## History

- **`⌘K` listed the item command help under its hits, and the top bar had a Search icon** (2026-11-19 until 2026-12-14, wi_e60e4785, the first decision of 09-dashboard-search.md). Before: the static list of item commands, filtered by the search text, stood in `SearchDialog` as in `HelpDialog`; the only commands it ran were Approve and Go to Runners.

- **The help dialog listed only the shortcuts, and the search only pages and items** (decision changed 2026-11-19, the command help decision at the top of 09-dashboard-search.md). Before: `?` showed the keyboard shortcuts and `⌘K` searched the pages and the loaded items; the item commands were explained only on the item page (button titles with their `/command` usage and "From a terminal: `factory <command> <short number>`").

- **The search listed only the items the page had loaded** (decision changed 2026-11-20, the closed items decision at the top of 09-dashboard-search.md). Before: `⌘K` filtered the pages and the cached open items, so a merged item was almost never found (the default items read leaves out closed ones). Now it also reads `items?closed=1`, lists closed hits last and labels them Merged or Closed.
