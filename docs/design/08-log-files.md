# 8. Enterprise: log files

- **Each source's log file is kept within 100 MB: a current file of at most 50 MB plus one older file (new decision, 2026-12-13, wi_91b13e73; current; replaces none).** `<state>/logs/<source>.log` is the current file. Before an append that would take it past 50 MB, the writer (`src/impl/log/log-rotation.ts`, called from `ConsoleLogger`) creates `<source>.log.lock` with an exclusive create, checks the size again under the lock, renames the file to `<source>.log.1` (replacing the older one) and appends to a new current file. The replacement of the older file is the cap: the disk holds at most two files per source.
- **Why 50 MB.** Two files of 50 MB bound each source at 100 MB, and the factory has three sources, so logs never take more than 300 MB. 50 MB keeps a tail read short: `logs.tail` reads only the end of a file, and a rotation never leaves more than one file to look at beyond the current one.
- **Safe with several processes.** A lock older than 10 seconds is stale (its holder died) and the next writer removes it. A writer that cannot get the lock appends without rotating and tries again on its next line. A process that still holds the old file open keeps writing to the renamed file, so no line is dropped in the rename.
- **Tail.** `logs.tail` (`readLogTail`) reads the current file; when it holds less than asked, it also reads the end of `<source>.log.1`, so the last lines show right after a rotation.
- Local filesystem only: SharedStorage has no append or rename and does not change. Existing files are not trimmed on upgrade: the first write past the limit rotates them.

- Replaced decisions of this topic: [history/08-log-files.md](history/08-log-files.md).
