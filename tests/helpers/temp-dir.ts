// Temp folders a test file makes, removed after the file's tests. Importing this file registers one afterAll in the
// importing test file (vitest isolates each file's modules, so each file gets its own list and hook): every folder
// tempDir made goes then, recursively, whatever the tests did. afterAll, not afterEach, so a folder made at module
// scope or in beforeAll lives through every test of the file. The per-run temp root (tests/setup/temp-root.ts)
// still removes what is left when the whole run ends; this removes each file's folders as soon as it is done, so a
// run that is killed leaves less behind and the file watcher sees fewer files at once.

import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const made: string[] = [];

/** A new folder `<tmpdir>/<prefix>XXXXXX`, removed after this test file's tests. `real`: its real path (macOS: /private/var/...). */
export function tempDir(prefix: string, o: { real?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return o.real ? realpathSync(dir) : dir;
}

/** Gives the owner write access to `dir` and every folder in it, so a test that made one read-only does not stop the removal. */
function writable(dir: string): void {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) writable(join(dir, e.name));
}

/** Removes `dir`; never fails the file: what is left goes with the run's temp root (tests/setup/temp-root.ts). */
function remove(dir: string): void {
  // A process a test started can still be writing (ENOTEMPTY): retry.
  const rm = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  try {
    rm();
  } catch {
    try {
      writable(dir);
      rm();
    } catch {
      // left for the run's temp root
    }
  }
}

afterAll(() => {
  for (const dir of made.splice(0)) remove(dir);
});
