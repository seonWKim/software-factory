// The `pool` sandbox (design 05-sandbox.md, Sandbox pool): a fixed number of warm run folders ("slots") under
// `<worktrees_dir>/.pool/`, each leased to one run at a time and reset to the next run's commit, instead of a new
// clone per run that is deleted at the end. A reset writes only the files that differ, and the slot keeps its
// node_modules while the lock file is unchanged, so a run no longer creates and deletes tens of thousands of files
// (the file-event load that slowed every build on macOS). Everything else is the per-task `noop` sandbox's: the
// trusted inputs, the clone set-up and every repo operation are inherited; this file holds only what differs.
// A lane (design 05-sandbox-pool.md, Lanes) is a named set of slots reserved for the runs whose spec names it, e.g. the
// merge queue's merge checks: a run naming no lane never leases a lane's slot, and a lane's run whose slots are all
// held falls back to the general slots, then a per-task folder.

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
/** A slot folder's name: `slot-<n>` for a general slot, `lane-<lane>-<n>` for a lane's reserved one. */
export const SLOT_FOLDER = /^(?:slot|lane-[a-z][a-z0-9-]*)-\d+$/;
/** A lane's name, as a spec's `lane` and the pool's `lanes` keys spell it. */
const LANE_NAME = /^[a-z][a-z0-9-]*$/;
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
  /** General slots at most; a run that finds every slot leased gets a per-task folder (`noop`'s). */
  readonly size: number;
  /** Slots reserved per lane, beyond `size`: only a run whose spec names the lane leases them. */
  readonly lanes?: Readonly<Record<string, number>>;
  readonly local?: boolean;
  /** Whether a lease holder's process is alive; a test fakes it. */
  readonly alive?: (pid: number) => boolean;
  /** The process id leases are taken for; a test fakes it. */
  readonly pid?: number;
}

/** Leased folders: a pool of `size` slots, each reset to the run's commit on lease. */
export class PoolSandbox extends NoOpSandbox {
  /** The general slots' folder names, in lease order. */
  private readonly general: readonly string[];
  /** Each lane's reserved slots' folder names, in lease order. */
  private readonly lanes: ReadonlyMap<string, readonly string[]>;
  private readonly alive: (pid: number) => boolean;
  private readonly pid: number;

  constructor(worktreesDir: string, o: PoolOptions, run?: ProcessRunner, wait?: Wait) {
    super(worktreesDir, run, wait, { local: o.local === true });
    this.general = Array.from({ length: o.size }, (_, n) => `slot-${n}`);
    const lanes = new Map<string, string[]>();
    for (const [lane, size] of Object.entries(o.lanes ?? {})) {
      if (!LANE_NAME.test(lane)) throw new Error(`pool lane "${lane}": a lane name is lower-case letters, digits and dashes`);
      if (size > 0) lanes.set(lane, Array.from({ length: size }, (_, n) => `lane-${lane}-${n}`));
    }
    this.lanes = lanes;
    this.alive = o.alive ?? pidAlive;
    this.pid = o.pid ?? process.pid;
  }

  private slotDir(name: string): string {
    return join(this.worktreesDir, POOL_DIR, name);
  }

  private slotLease(name: string): string {
    return `${this.slotDir(name)}.lease`;
  }

  /** The lock file hash of the node_modules the slot keeps, beside the slot (never inside it, where an agent writes). */
  private slotDeps(name: string): string {
    return `${this.slotDir(name)}.deps`;
  }

  /** Every slot's folder name: the general ones, then each lane's. */
  private allSlots(): string[] {
    return [...this.general, ...[...this.lanes.values()].flat()];
  }

  /** The slot a handle's folder is, or null for a per-task folder. */
  private slotOf(handle: Pick<SandboxHandle, "workdir">): string | null {
    return this.allSlots().find((name) => handle.workdir === this.slotDir(name)) ?? null;
  }

  /**
   * Leases a slot: for a spec naming a lane, that lane's reserved slots first; then the general slots (never another
   * lane's). In each set a free slot first, then one whose holder's process is gone (a crashed run, its end unknown,
   * so the slot's node_modules is dropped). Every slot held by a live process: a per-task folder, as `noop` makes.
   */
  override async create(spec: SandboxSpec): Promise<SandboxHandle> {
    const id = `sbx_${randomUUID().slice(0, 8)}`;
    const trusted = await this.trusted(spec);
    const own = spec.lane === undefined ? [] : (this.lanes.get(spec.lane) ?? []);
    for (const slots of [own, this.general]) {
      for (const reclaim of [false, true]) {
        for (const name of slots) {
          if (reclaim && !(await reclaimLease(this.slotLease(name), this.alive))) continue;
          if (!(await takeLease(this.slotLease(name), { id, pid: this.pid }))) continue;
          if (reclaim) await this.dropDeps(name);
          const handle = await this.prepare(name, id, spec, trusted);
          if (handle) return handle;
        }
      }
    }
    return super.create(spec);
  }

  /**
   * Resets slot `name` for lease `id`; a slot whose reset fails is made again from nothing once. Null (the lease
   * released) when that fails too: the caller tries the next slot, then a per-task folder.
   */
  private async prepare(name: string, id: string, spec: SandboxSpec, t: TrustedInputs): Promise<SandboxHandle | null> {
    const workdir = this.slotDir(name);
    for (const fromScratch of [false, true]) {
      try {
        if (fromScratch) {
          await rm(workdir, { recursive: true, force: true });
          await this.dropDeps(name);
        } else await this.scrub(workdir);
        await this.populate(workdir, spec, t);
        // -ff: also nested git folders (the base rerun's `.factory-base`); -x: ignored build output too. node_modules
        // stays, and goes below unless its stamp matches the lock file now checked out.
        await this.git(workdir, ["clean", "-ffdxq", "-e", `/${DEPS_DIR}`]);
        const kept = await this.keptDeps(name);
        const deps = await manifestsHash(workdir);
        await updateLease(this.slotLease(name), { id, pid: this.pid, deps });
        return { id, workdir, base_sha: t.base_sha, ...(kept ? { kept_deps: kept } : {}) };
      } catch {
        // The slot is broken (an agent removed its .git, a git error): the second pass makes it again.
      }
    }
    await rm(workdir, { recursive: true, force: true });
    await this.dropDeps(name);
    await releaseLease(this.slotLease(name), id);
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
  private async keptDeps(name: string): Promise<string | null> {
    const workdir = this.slotDir(name);
    const stamp = (await readFile(this.slotDeps(name), "utf8").catch(() => "")).trim();
    const lock = await readFile(join(workdir, LOCK_FILE), "utf8").catch(() => null);
    const present = (await stat(join(workdir, DEPS_DIR)).catch(() => null))?.isDirectory() === true;
    if (stamp && lock !== null && present && stamp === lockHash(lock)) return stamp;
    await this.dropDeps(name);
    return null;
  }

  /** Removes the slot's node_modules and its stamp. */
  private async dropDeps(name: string): Promise<void> {
    await rm(join(this.slotDir(name), DEPS_DIR), { recursive: true, force: true });
    await rm(this.slotDeps(name), { force: true });
  }

  /** A slot leased to `id`, or the per-task folder `id` (`noop`'s reattach), for a paused run resumed on this host. */
  override async reattach(id: string): Promise<SandboxHandle | null> {
    if (!SANDBOX_ID.test(id)) return null;
    for (const name of this.allSlots()) {
      if ((await readLease(this.slotLease(name)))?.id === id) return { id, workdir: this.slotDir(name) };
    }
    return super.reattach(id);
  }

  /**
   * Returns a slot: stamps the node_modules it keeps with the lock file's hash, or drops it when the run failed or
   * changed package.json or package-lock.json (decision 3) without saying its install passed on them
   * (`end.deps_installed`), then ends the lease. The files stay for the next reset.
   * A handle that no longer holds its slot (a second destroy) changes nothing. A per-task folder: `noop`'s destroy.
   */
  override async destroy(handle: SandboxHandle, end?: FolderEnd): Promise<void> {
    const name = this.slotOf(handle);
    if (name === null) return super.destroy(handle, end);
    const lease = await readLease(this.slotLease(name));
    if (lease?.id !== handle.id) return;
    await this.stampDeps(name, lease, end ?? { failed: false }).catch(() => this.dropDeps(name));
    await releaseLease(this.slotLease(name), handle.id);
  }

  private async stampDeps(name: string, lease: FolderLease, end: FolderEnd): Promise<void> {
    const workdir = this.slotDir(name);
    const lock = await readFile(join(workdir, LOCK_FILE), "utf8").catch(() => null);
    const touched = lease.deps === undefined || (await manifestsHash(workdir)) !== lease.deps;
    const present = (await stat(join(workdir, DEPS_DIR)).catch(() => null))?.isDirectory() === true;
    if (end.failed || (touched && end.deps_installed !== true) || lock === null || !present) return this.dropDeps(name);
    await writeFile(this.slotDeps(name), `${lockHash(lock)}\n`);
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
