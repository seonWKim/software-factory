// Run folders (design 08-cleanup): each `sbx_<8 hex>` clone in this host's worktrees folder, owned by the item
// whose branch (`<prefix><id>`) it has checked out. A folder whose owner lease names a dead process, or that has no
// owner lease (made before leases), is an orphan: its run's process died before `destroy` ran, so the store's runs,
// not the item's stage, decide when it goes (Orphaned run folders). A detached folder (a triage run) belongs to no
// item; an orphaned one goes once unused for keep_hours, a live one stays. A folder goes only when it has no
// uncommitted changes; commits the repository lacks are first kept as `refs/factory/kept/<folder>/...`.

import { readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { LEASES_DIR, pidAlive, readLease } from "../../../shared/folder-lease.js";
import { folderSize } from "../../folder-size.js";
import { type Resource, defineCleanupHandler } from "../../handler.js";
import { UNKNOWN_COMMITS, folderUnsafe, keepCommits } from "../../removal-safety.js";

const KIND = "run-folder";

/** The branch a clone has checked out (from its `.git/HEAD`), or null when detached or unreadable. */
async function checkedOut(dir: string): Promise<string | null> {
  const head = await readFile(join(dir, ".git", "HEAD"), "utf8").catch(() => "");
  return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1]?.trim() ?? null;
}

/** When the folder was last used: the newest of its own, its git index's and its HEAD's modification times (ms). */
async function lastUsed(dir: string): Promise<number> {
  const times = await Promise.all([dir, join(dir, ".git", "index"), join(dir, ".git", "HEAD")].map((p) => stat(p).then((s) => s.mtimeMs, () => 0)));
  return Math.max(...times);
}

/** The folder's orphan facts when its making process is gone (`dead`) or unknown (no lease); undefined while it lives. */
async function orphanOf(worktreesDir: string, name: string, path: string): Promise<Resource["orphan"]> {
  const lease = await readLease(join(worktreesDir, LEASES_DIR, name));
  if (lease && pidAlive(lease.pid)) return undefined;
  return { folder_id: name, owner: lease ? "dead" : "unknown", last_used: await lastUsed(path) };
}

export default defineCleanupHandler({
  name: KIND,
  order: 20,
  async list(env) {
    const out: Resource[] = [];
    for (const name of (await readdir(env.worktreesDir).catch(() => [] as string[])).sort()) {
      const path = join(env.worktreesDir, name);
      if (!env.runFolder.test(name) || !(await stat(join(path, ".git")).catch(() => null))?.isDirectory()) continue;
      const branch = await checkedOut(path);
      const orphan = await orphanOf(env.worktreesDir, name, path);
      const base = { kind: KIND, key: path, label: `run folder ${path}`, data: { path, name, branch: branch ?? "" }, ...(orphan ? { orphan } : {}) };
      if (branch === null) out.push({ ...base, item_id: null, unowned: "detached (a triage run): no item branch", ...(orphan ? { idle_since: orphan.last_used } : {}) });
      else if (!branch.startsWith(env.branchPrefix)) out.push({ ...base, item_id: null, unowned: `on ${branch}, not an item branch` });
      else out.push({ ...base, item_id: branch.slice(env.branchPrefix.length) });
    }
    return out;
  },
  accepts: (r) => r.kind === KIND && typeof r.data.path === "string",
  // Commits the repository lacks do not keep a folder: cleanup keeps them as refs before it removes the folder.
  keep: async (r, env) => {
    const why = await folderUnsafe(env.run, env.repo, String(r.data.path), true);
    return why === UNKNOWN_COMMITS ? null : why;
  },
  async cleanup(r, env) {
    const path = String(r.data.path);
    await keepCommits(env.run, env.repo, path, String(r.data.name));
    const bytes = await folderSize(env, path);
    await rm(path, { recursive: true });
    await rm(join(env.worktreesDir, LEASES_DIR, String(r.data.name)), { force: true });
    return { bytes };
  },
});
