# 09-dashboard-suggestions history

- **Suggestions was a page at `/app/suggestions`, in the sidebar's Tasks group, with a `PageHeader` and a Lightbulb icon** (until 2026-12-12, phase 2 of 3 of local-task-tk_53668890; replaced by the Plugins-tab decision at the top of 09-dashboard-suggestions.md). Before: `SuggestionsPage` was a route in `App.tsx` and an entry in `pages.ts`; `page.suggestions` was its heading and sidebar label.

- **The Dismiss dialog did not say whether the suggestion returns** (until 2026-12-10, wi_7a25bd2c; replaced by the open-row decision at the top of 09-dashboard-suggestions.md). Before: it read "Closes this suggestion as dismissed. You cannot undo this."

- **The kind badge was a bare word in a status colour, with no title legend** (until 2026-12-12, wi_b4abb48b; replaced by the neutral Badge with a title legend in the Row bullet of 09-dashboard-suggestions.md). Before: "Automate" (info), "Feedback" (warn), "Link" (ok); Korean 자동화, 피드백, 링크; the open-row decision said "No badge legend: the line explains each kind."

- **The open automate row said Accept does not create the task yet** (until 2026-12-12, wi_b4abb48b; accept now makes the schedule). Before: "If you accept: the factory marks this accepted. It does not create the task yet."

- **The empty page always said how to turn on an activity source** (until 2026-12-11, wi_fa50dc8f; replaced by the empty-page decision at the top of 09-dashboard-suggestions.md). Before: "With no suggestion at all, an `EmptyState` says how to turn on an activity source and links to Settings → My day (`/app/settings#my-day`; the section is added by wi_070dc59d, so until it merges the link opens Settings without it)."
