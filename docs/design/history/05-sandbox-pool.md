## History

- **The warm step ignored a kept node_modules** (until 2026-12-13, wi_b4239e9c, "The warm step skips on a kept node_modules"). Before: `depsKept` existed but nothing called it, so every run restored or installed node_modules again in a warm slot.
- **Merge checks lease any slot** (decision changed 2026-12-06, Lanes above). Before: a queue entry's `merge-check` run leased any general slot, or a per-task folder, like every other run, and ran the install step on every check.
