# History: 9. Status page: dashboard Rules page, waiting rows and verdicts

Older replaced decisions of this topic are in [09-dashboard-rules.md](09-dashboard-rules.md).

- **The card said nothing of the Proposals page** (decision added 2026-12-13, wi_3fe546a2). Before: the page read `GET /api/v1/proposals` for its skill drafts only, and with no rule entry and no skill draft the card read "Nothing waits for a verdict" even while an entity proposal waited.

- **The waiting groups and verdicts used the machine words** (decision changed 2026-12-11, daily design review, wi_15a66688). Before: the groups were "Rule candidates" and "Structure proposals", the verdicts "Promote", "Hold" and "Reject", the candidates line sat only in the closed "How promoting works" disclosure, the Retire consequence showed only in the Retire dialog, and the verdict dialog's confirm button read "Send promote", "Send hold" or "Send reject".

- **The candidates group showed two lines** (decision changed 2026-12-13, daily design review). Before: under the candidates title two muted lines showed: "Approve one and every agent follows it from the next run. You can retire it later under In effect." and the Retire consequence (`rules.consequenceRetire`, "Retiring removes this rule from your rules, records the verdict and updates your agents' instructions; it leaves every run's prompt from the next run on."), which describes a different action.
