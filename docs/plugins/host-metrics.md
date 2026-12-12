# HostMetrics

What it does: reads how much memory and swap the host has left, and which processes hold the most. `sample(exclude_pids)` returns `swap_used_mb` and `swap_total_mb` (whole megabytes), `free_memory_percent` (0 to 100) and `processes`: the top 5 processes by resident memory, one row per process and never a sum per name, each `{ pid, started, name, rss_mb, compressed_mb }`, memory in whole megabytes; or null when the host cannot be read. It never throws. `exclude_pids`: every process one of these started, directly or through others, is left out before the top 5 are picked; the processes named stay in. `pid` and `started` (the start time as the host prints it) together identify one process, since a pid is reused. Samples are stored one per 10-minute slot in `controller_host_samples` (`writeHostSample`, insert-or-ignore by `slot_at`, `processes` as a JSON array; `pruneHostSamples` deletes the old ones).

The controller's `host-metrics` unit calls `sample()` once per 10-minute slot on its poll with the pids of this machine's live workers (`listWorkerProcesses`, rows whose `host` is this machine's host id), stores the reading, reads the last 24 hours back (`listHostSamples`, newest first) and raises the host memory alarms (design 05-alarms). compose.ts builds the selected plugin once, with `runProcess` as its command runner.

Privacy: a plugin keeps only each process's pid, start time and name (the last path segment of its executable), never its command line, which may carry a secret. The pid and start time are stored and never shown.

Plugins:

- `darwin`: `DarwinHostMetrics` (macOS). On each `sample()` it runs these through the command runner its context gives (`runProcess`), each with a 30-second timeout, in `/`, with only `PATH=/usr/sbin:/usr/bin:/bin` and `LANG=C` (no HOME, no inherited variable, no secret) (macOS's own tool folders, and a locale whose output always parses the same):
  - `sysctl vm.swapusage`: swap `total` and `used`.
  - `ps -Ao pid=,ppid=,rss=,lstart=,comm=`: each process's pid, parent, resident memory, start time and executable. The parent chain finds what an excluded pid started.
  - `memory_pressure`: its `System-wide memory free percentage` line.
  - `top -l 1 -stats cmprs,command`: compressed memory per process, summed per name. top cuts a name at 16 characters, so a longer name matches the cut one. The sum goes to the process of that name with the most resident memory, and the others get 0, as does a name top did not print.
  - A command that fails, times out or prints something unreadable makes the sample null. Building the plugin runs nothing.
  - Enable: `"plugins": { "host_metrics": "darwin", ... }`, or leave `host_metrics` out on macOS. Secrets: none. Settings: none; the four commands ship with macOS.
- `none`: `NoHostMetrics`. Reads nothing: `sample()` is always null. For Linux, Windows, servers and tests.
  - Enable: `"plugins": { "host_metrics": "none", ... }`, or leave `host_metrics` out on any OS other than macOS. Secrets: none.

Platform default: with no `plugins.host_metrics` key, the factory picks `darwin` when `process.platform` is `darwin` and `none` everywhere else. The checked-in `factory.config.json` has no `host_metrics` key, so the platform decides.

Turn on / off: set `plugins.host_metrics` to `darwin` (on) or `none` (off); delete the key to go back to the platform default.

Linux and Windows plugins do not exist yet.

## History

- **Memory was summed per process name** (decision changed 2026-12-12, design 05-alarms, "The memory alarm follows one process, not a name"). Before: `sample()` took no argument and `processes` held the top 5 names, each `{ name, rss_mb, compressed_mb }` summed over every process of that name.
