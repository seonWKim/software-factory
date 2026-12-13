# History: 9. Status page: dashboard Workers

- **The Workers page** (new decision, 2026-11-20, wi_ca3ff607; replaced 2026-11-28). Before: a page at `/app/workers` in the sidebar's System block after Health, a `PageHeader` over two `Card`s (the run timeline and the item dependency graph) with the window switch in its `PageToolbar` and a one-line description. Replaced by the two cards in Health's Runs tab, see [09-dashboard-workers.md](../09-dashboard-workers.md).

- **Timeline lanes come from time only** (replaced 2026-12-11, wi_13503b2f). Before: runs had no worker slot, so `packLanes` put each run in the lowest lane free by its start, the lane count was the most runs at once, the count line read "At most {count} at once", and the window switch offered 1h, 6h and 24h. Now: one lane per host and slot index from each attempt's `worker_id`, test-slot waits and holds drawn on the bar, "{count} worker slots", and a 7d window.
