// The `pool` sandbox (design 05-sandbox.md, Sandbox pool): a fixed number of warm run folders ("slots") under
// `<worktrees_dir>/.pool/`, each leased to one run at a time and reset to the next run's commit, instead of a new
// clone per run that is deleted at the end. A reset writes only the files that differ, and the slot keeps its
// node_modules while the lock file is unchanged, so a run no longer creates and deletes tens of thousands of files
// (the file-event load that slowed every build on macOS). Everything else is the per-task `noop` sandbox's: the
// trusted inputs, the clone set-up and every repo operation are inherited; this file holds only what differs.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "../../shared/hash.js";
import { DEPS_DIR, LOCK_FILE, MANIFEST_FILE, lockHash } from "../../shared/kept-deps.js";
import type { FolderEnd, SandboxHandle, SandboxSpec } from "../../shared/sandbox.js";
import { type FolderLease, pidAlive, readLease, reclaimLease, releaseLease, takeLease, updateLease } from "../../shared/folder-lease.js";
import { NoOpSandbox, type ProcessRunner, type TrustedInputs, type Wait } from "./noop-sandbox.js";

/** The folder under the worktrees dir holding the slots, their leases and their dependency stamps. */
export const POOL_DIR = ".pool";
/** A slot folder's name: `slot-<n>`. */
export const SLOT_FOLDER = /^slot-\d+$/;
/** The ids `create` hands out, as the noop sandbox's, so a stored id never names a path. */
const SANDBOX_ID = /^sbx_[0-9a-f]{8}$/;

/**
 * Git folder entries an agent may have written that a reset removes before any git command runs in the slot: hooks,
 * info (attributes and excludes), linked worktrees (`.factory-base`), submodules, every ref and reflog, and any
 * operation in progress. `config` is replaced, not removed. The index and the objects stay: the index is what lets
 * `checkout --force` skip files that already match.
 */
const GIT_SCRUB = [
  "hooks", "info", "worktrees", "modules", "refs", "logs", "packed-refs", "shallow", "rebase-merge", "rebase-apply", "sequencer",
  "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "ORIG_HEAD", "FETCH_HEAD", "AUTO_MERGE",
];

export interface PoolOptions {
  /** Slots at most; a run that finds every slot leased gets a per-task folder (`noop`'s). */
  readonly size: number;
  readonly local?: boolean;
  /** Whether a lease holder's process is alive; a test fakes it. */
  readonly alive?: (pid: number) => boolean;
  /** The process id leases are taken for; a test fakes it. */
  readonly pid?: number;
}

/** Leased folders: a pool of `size` slots, each reset to the run's commit on lease. */
export class PoolSandbox extends NoOpSandbox {
  private readonly size: number;
  private readonly alive: (pid: number) => boolean;
  private readonly pid: number;

  constructor(worktreesDir: string, o: PoolOptions, run?: ProcessRunner, wait?: Wait) {
    super(worktreesDir, run, wait, { local: o.local === true });
    this.size = o.size;
    this.alive = o.alive ?? pidAlive;
    this.pid = o.pid ?? process.pid;
  }

  private slotDir(n: number): string {
    return join(this.worktreesDir, POOL_DIR, `slot-${n}`);
  }

  private slotLease(n: number): string {
    return `${this.slotDir(n)}.lease`;
  }

  /** The lock file hash of the node_modules the slot keeps, beside the slot (never inside it, where an agent writes). */
  private slotDeps(n: number): string {
    return `${this.slotDir(n)}.deps`;
  }

  /** The slot a handle's folder is, or null for a per-task folder. */
  private slotOf(handle: Pick<SandboxHandle, "workdir">): number | null {
    for (let n = 0; n < this.size; n++) if (handle.workdir === this.slotDir(n)) return n;
    return null;
  }

  /**
   * Leases a slot: a free one first, then one whose holder's process is gone (a crashed run, its end unknown, so the
   * slot's node_modules is dropped). Every slot held by a live process: a per-task folder, as `noop` makes.
   */
  override async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const id = `sbx_${randomUUID().slice(0, 8)}`;
    const trusted = await this.trusted(spec);
    for (const reclaim of [false, true]) {
      for (let n = 0; n < this.size; n++) {
        if (reclaim && !(await reclaimLease(this.slotLease(n), this.alive))) continue;
        if (!(await takeLease(this.slotLease(n), { id, pid: this.pid }))) continue;
        if (reclaim) await this.dropDeps(n);
        const handle = await this.prepare(n, id, spec, trusted);
        if (handle) return handle;
      }
    }
    return super.create(spec);
  }

  /**
   * Resets slot `n` for lease `id`; a slot whose reset fails is made again from nothing once. Null (the lease
   * released) when that fails too: the caller tries the next slot, then a per-task folder.
   */
  private async prepare(n: number, id: string, spec: SandboxSpec, t: TrustedInputs): Promise<SandboxHandle | null> {
    const workdir = this.slotDir(n);
    for (const fromScratch of [false, true]) {
      try {
        if (fromScratch) {
          await rm(workdir, { recursive: true, force: true });
          await this.dropDeps(n);
        } else await this.scrub(workdir);
        await this.populate(workdir, spec, t);
        // -ff: also nested git folders (the base rerun's `.factory-base`); -x: ignored build output too. node_modules
        // stays, and goes below unless its stamp matches the lock file now checked out.
        await this.git(workdir, ["clean", "-ffdxq", "-e", `/${DEPS_DIR}`]);
        const kept = await this.keptDeps(n);
        const deps = await manifestsHash(workdir);
        await updateLease(this.slotLease(n), { id, pid: this.pid, deps });
        return { id, workdir, base_sha: t.base_sha, ...(kept ? { kept_deps: kept } : {}) };
      } catch {
        // The slot is broken (an agent removed its .git, a git error): the second pass makes it again.
      }
    }
    await rm(workdir, { recursive: true, force: true });
    await this.dropDeps(n);
    await releaseLease(this.slotLease(n), id);
    return null;
  }

  /**
   * Removes from the slot's git folder everything an agent may have written there (GIT_SCRUB), and replaces its config
   * with a freshly initialized one, all with file operations, so no git command reads agent-written config, hooks or
   * attributes. A slot with no git folder is left to populate, which makes one.
   */
  private async scrub(workdir: string): Promise<void> {
    const git = join(workdir, ".git");
    if (!(await stat(git).catch(() => null))?.isDirectory()) {
      await rm(workdir, { recursive: true, force: true });
      return;
    }
    for (const entry of GIT_SCRUB) await rm(join(git, entry), { recursive: true, force: true });
    await rm(join(git, "objects", "info"), { recursive: true, force: true });
    // git recognizes a git folder by its refs folder: made again, empty.
    for (const d of ["refs/heads", "refs/tags"]) await mkdir(join(git, d), { recursive: true });
    const tmpl = join(this.worktreesDir, POOL_DIR, `.init-${randomUUID().slice(0, 8)}`);
    try {
      await this.git(this.worktreesDir, ["init", "--quiet", "--template=", tmpl]);
      await writeFile(join(git, "config"), await readFile(join(tmpl, ".git", "config")));
      await writeFile(join(git, "HEAD"), await readFile(join(tmpl, ".git", "HEAD")));
    } finally {
      await rm(tmpl, { recursive: true, force: true });
    }
  }

  /** The slot's stamp when its node_modules matches the checked-out lock file; otherwise node_modules goes. */
  private async keptDeps(n: number): Promise<string | null> {
    const workdir = this.slotDir(n);
    const stamp = (await readFile(this.slotDeps(n), "utf8").catch(() => "")).trim();
    const lock = await readFile(join(workdir, LOCK_FILE), "utf8").catch(() => null);
    const present = (await stat(join(workdir, DEPS_DIR)).catch(() => null))?.isDirectory() === true;
    if (stamp && lock !== null && present && stamp === lockHash(lock)) return stamp;
    await this.dropDeps(n);
    return null;
  }

  /** Removes the slot's node_modules and its stamp. */
  private async dropDeps(n: number): Promise<void> {
    await rm(join(this.slotDir(n), DEPS_DIR), { recursive: true, force: true });
    await rm(this.slotDeps(n), { force: true });
  }

  /** A slot leased to `id`, or the per-task folder `id` (`noop`'s reattach), for a paused run resumed on this host. */
  override async reattach(id: string): Promise<SandboxHandle | null> {
    if (!SANDBOX_ID.test(id)) return null;
    for (let n = 0; n < this.size; n++) {
      if ((await readLease(this.slotLease(n)))?.id === id) return { id, workdir: this.slotDir(n) };
    }
    return super.reattach(id);
  }

  /**
   * Returns a slot: stamps the node_modules it keeps with the lock file's hash, or drops it when the run failed or
   * changed package.json or package-lock.json (decision 3), then ends the lease. The files stay for the next reset.
   * A handle that no longer holds its slot (a second destroy) changes nothing. A per-task folder: `noop`'s destroy.
   */
  override async destroy(handle: SandboxHandle, end?: FolderEnd): Promise<void> {
    const n = this.slotOf(handle);
    if (n === null) return super.destroy(handle, end);
    const lease = await readLease(this.slotLease(n));
    if (lease?.id !== handle.id) return;
    await this.stampDeps(n, lease, end?.failed === true).catch(() => this.dropDeps(n));
    await releaseLease(this.slotLease(n), handle.id);
  }

  private async stampDeps(n: number, lease: FolderLease, failed: boolean): Promise<void> {
    const workdir = this.slotDir(n);
    const lock = await readFile(join(workdir, LOCK_FILE), "utf8").catch(() => null);
    const touched = lease.deps === undefined || (await manifestsHash(workdir)) !== lease.deps;
    const present = (await stat(join(workdir, DEPS_DIR)).catch(() => null))?.isDirectory() === true;
    if (failed || touched || lock === null || !present) return this.dropDeps(n);
    await writeFile(this.slotDeps(n), `${lockHash(lock)}\n`);
  }

  /** The slot folders that exist, for teardown and tests. */
  async slots(): Promise<string[]> {
    const names = await readdir(join(this.worktreesDir, POOL_DIR)).catch(() => [] as string[]);
    return names.filter((x) => SLOT_FOLDER.test(x)).sort().map((x) => join(this.worktreesDir, POOL_DIR, x));
  }
}

/** One hash of package.json and package-lock.json as the folder has them (a missing one hashes as empty), read as files, not through git. */
async function manifestsHash(workdir: string): Promise<string> {
  const read = (f: string) => readFile(join(workdir, f), "utf8").catch(() => "");
  return sha256Hex([await read(MANIFEST_FILE), "\0", await read(LOCK_FILE)], 16);
}
