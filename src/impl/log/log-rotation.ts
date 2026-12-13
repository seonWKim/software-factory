import { appendFileSync, closeSync, openSync, renameSync, statSync, unlinkSync } from "node:fs";
import type { Clock } from "../../interfaces/clock.js";

/** The most one current log file holds (design 08-log-files): with the one older file, a source takes at most twice this. */
export const LOG_FILE_LIMIT_BYTES = 50 * 1024 * 1024;
/** A rotation lock older than this is stale: its holder died. */
export const LOCK_STALE_MS = 10_000;

const sizeOf = (path: string): number => {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
};

/** Rotates `path` to `path.1` under `path.lock`; a writer that cannot get the lock returns and appends without rotating. */
function rotate(path: string, limit: number, add: number, clock: Clock): void {
  const lock = `${path}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, "wx", 0o600);
  } catch {
    try {
      if (clock.now().getTime() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
    } catch {
      // The holder finished or another writer removed it first.
    }
    return;
  }
  try {
    // Checked again under the lock: another process may have rotated already.
    if (sizeOf(path) + add > limit) renameSync(path, `${path}.1`);
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      // Removed as stale by another writer.
    }
  }
}

/** Appends `line` to `path`, first rotating the file when the line would take it past `limit`. Other processes holding the old file open keep writing to `path.1`: no line is dropped. */
export function appendRotating(path: string, line: string, clock: Clock, limit: number = LOG_FILE_LIMIT_BYTES): void {
  const add = Buffer.byteLength(line);
  const size = sizeOf(path);
  if (size > 0 && size + add > limit) {
    try {
      rotate(path, limit, add, clock);
    } catch {
      // Rotation is best effort: the line is appended either way.
    }
  }
  appendFileSync(path, line, { mode: 0o600 });
}
