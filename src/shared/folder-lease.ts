// Run folder leases on this host (design 05-sandbox.md, Run folder leases): one small JSON file per folder that a
// process holds, created with `wx` so only one process can take it. A run folder exists only on the host that made
// it, so the lease lives beside the folders on that host's disk, not in the store: every process on the host sees
// the same file, and no other host could use the folder anyway. The holder's pid tells a crashed holder (pid gone)
// from a live one; a reused pid only makes a dead holder look alive, which keeps the folder longer (safe).

import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

/** The folder under the worktrees dir holding each per-run folder's owner lease, named by the folder's id. */
export const LEASES_DIR = ".leases";

/** What a lease file holds. */
export interface FolderLease {
  /** The sandbox handle id that holds the folder. */
  readonly id: string;
  /** The holder's process id. */
  readonly pid: number;
  /** The pool's fingerprint of the dependency manifests at lease time (pool-sandbox.ts); absent elsewhere. */
  readonly deps?: string | null;
}

/** Whether process `pid` is alive on this host: signal 0 checks without sending (EPERM: alive, another user's). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the lease at `path` for `lease.id`: false when another holder has it. Only one of two racing takers wins. */
export async function takeLease(path: string, lease: FolderLease): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, `${JSON.stringify(lease)}\n`, { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/** The lease at `path`, or null when there is none or it cannot be read. */
export async function readLease(path: string): Promise<FolderLease | null> {
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return null;
  try {
    const v = JSON.parse(text) as FolderLease;
    return typeof v.id === "string" && typeof v.pid === "number" ? v : null;
  } catch {
    return null;
  }
}

/** Rewrites the holder's own lease (its id still in the file); false when `id` no longer holds it. */
export async function updateLease(path: string, lease: FolderLease): Promise<boolean> {
  const now = await readLease(path);
  if (now?.id !== lease.id) return false;
  const tmp = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(lease)}\n`);
  await rename(tmp, path);
  return true;
}

/** Ends `id`'s lease at `path`; false (nothing done) when `id` does not hold it, so a second release is a no-op. */
export async function releaseLease(path: string, id: string): Promise<boolean> {
  if ((await readLease(path))?.id !== id) return false;
  await unlink(path).catch(() => undefined);
  return true;
}

/**
 * Removes the lease at `path` when its holder's process is gone (`alive` false), so the caller can take it: true when
 * this call removed it. A live holder's lease, or one that changed while this ran, stays. Two reclaimers serialize on
 * a lock folder (`mkdir`), and the lease is read again under it, so a lease another process just took is never removed.
 */
export async function reclaimLease(path: string, alive: (pid: number) => boolean = pidAlive): Promise<boolean> {
  const stale = await readLease(path);
  if (!stale || alive(stale.pid)) return false;
  const lock = `${path}.reclaim`;
  if (!(await lockDir(lock, alive))) return false;
  try {
    const again = await readLease(path);
    if (again?.id !== stale.id || alive(again.pid)) return false;
    await unlink(path);
    return true;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Makes the lock folder holding this process's pid; false when another live reclaimer holds it. A lock whose pid file
 * names a dead process (a reclaimer that died mid-reclaim) is removed once and taken.
 */
async function lockDir(lock: string, alive: (pid: number) => boolean): Promise<boolean> {
  for (let i = 0; i < 2; i++) {
    try {
      await mkdir(lock);
      await writeFile(join(lock, "pid"), String(process.pid));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const pid = Number(await readFile(join(lock, "pid"), "utf8").catch(() => ""));
      if (!pid || alive(pid)) return false;
      await rm(lock, { recursive: true, force: true });
    }
  }
  return false;
}
