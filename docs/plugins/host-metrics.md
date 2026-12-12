# HostMetrics

What it does: reads how much memory and swap the host has left, and which processes hold the most. `sample()` returns `swap_used_mb` and `swap_total_mb` (whole megabytes), `free_memory_percent` (0 to 100) and `processes`: the top 5 process names by resident memory, each `{ name, rss_mb, compressed_mb }` in whole megabytes; or null when the host cannot be read. It never throws. Samples are stored one per 10-minute slot in `controller_host_samples` (`writeHostSample`, insert-or-ignore by `slot_at`, `processes` as a JSON array; `pruneHostSamples` deletes the old ones).

The controller's `host-metrics` unit calls `sample()` once per 10-minute slot on its poll, stores the reading, reads the last 24 hours back (`listHostSamples`, newest first) and raises the host memory alarms (design 05-alarms). compose.ts builds the selected plugin once, with `runProcess` as its command runner.

Privacy: a plugin keeps only each process's name (the last path segment of its executable), never its command line, which may carry a secret.

Plugins:

- `darwin`: `DarwinHostMetrics` (macOS). On each `sample()` it runs these through the command runner its context gives (`runProcess`), each with a 30-second timeout, in `/`, with only `PATH=/usr/sbin:/usr/bin:/bin` and `LANG=C` (no HOME, no inherited variable, no secret) (macOS's own tool folders, and a locale whose output always parses the same):
  - `sysctl vm.swapusage`: swap `total` and `used`.
  - `ps -Ao rss=,comm=`: resident memory per process, summed per name.
  - `memory_pressure`: its `System-wide memory free percentage` line.
  - `top -l 1 -stats cmprs,command`: compressed memory per process, summed per name. top cuts a name at 16 characters, so a longer name matches the cut one; a name top did not print gets 0.
  - A command that fails, times out or prints something unreadable makes the sample null. Building the plugin runs nothing.
  - Enable: `"plugins": { "host_metrics": "darwin", ... }`, or leave `host_metrics` out on macOS. Secrets: none. Settings: none; the four commands ship with macOS.
- `none`: `NoHostMetrics`. Reads nothing: `sample()` is always null. For Linux, Windows, servers and tests.
  - Enable: `"plugins": { "host_metrics": "none", ... }`, or leave `host_metrics` out on any OS other than macOS. Secrets: none.

Platform default: with no `plugins.host_metrics` key, the factory picks `darwin` when `process.platform` is `darwin` and `none` everywhere else. The checked-in `factory.config.json` has no `host_metrics` key, so the platform decides.

Turn on / off: set `plugins.host_metrics` to `darwin` (on) or `none` (off); delete the key to go back to the platform default.

Linux and Windows plugins do not exist yet.

## History

No earlier decision is recorded for this topic.
