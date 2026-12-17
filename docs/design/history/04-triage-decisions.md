# 04-triage-decisions: history

- **Split specs still filed their phases when an answer closed the item** (2026-11-30 to 2026-12-18; replaced by "A split spec whose answer closes the item closes it at approval too"). Before: "Split specs still file their phases; owner-only decisions still wait." `approveCheck` returned the split filing before it looked for a closing answer, so `/approve` with "1: No: keep them headless; close this item" (command 4226, wi_5346ce37) filed phases 5418bea9 and 3755e953, which were rejected by hand.
