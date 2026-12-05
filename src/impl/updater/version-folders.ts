import { sha256Hex } from "../../shared/hash.js";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { Logger } from "../../core/log.js";
import type { ExecResult } from "../../interfaces/sandbox.js";
import type { CommandRunner } from "../../interfaces/updater.js";

/** Written into dist/ after a successful build: the revision that dist/ was built from. */
export const BUILT_MARKER = ".factory-built-rev";
/** Written into a version folder when its child starts: the child's pid. The orphan sweep reads it. */
export const PID_FILE = ".factory-pid";
const TAIL = 2000;

export const tail = (s: string, n = TAIL) => (s.length > n ? s.slice(-n) : s);

export function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True if `path` is `dir` or below it. */
export const within = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/**
 * Cleanup's selection: every folder of `all` not kept and not linked into by a kept folder (`links`: the kept
 * folders' node_modules link targets), in the order of `all`. No I/O.
 */
export function foldersToRemove(all: readonly string[], kept: ReadonlySet<string>, links: readonly (string | null)[]): string[] {
  return all.filter((dir) => !kept.has(dir) && !links.some((t) => t !== null && within(t, dir)));
}

export interface VersionFoldersOptions {
  repoPath: string;
  /** `<state_dir>/versions`: one detached worktree per version. */
  versionsDir: string;
  /** `<state_dir>/deps`: node_modules installs. */
  depsDir: string;
  run: CommandRunner;
  env: Readonly<Record<string, string>>;
  log: Logger;
  signal: AbortSignal;
  /** Whether a pid names a live process (the orphan sweep). Default: `process.kill(pid, 0)`. */
  pidAlive?: (pid: number) => boolean;
  exec: (cwd: string, cmd: readonly string[]) => Promise<ExecResult>;
  git: (cwd: string, args: string[]) => Promise<string>;
}

/** The version folders under versions/ and the installs under deps/: create, build, sweep and cleanup. */
export class VersionFolders {
  /** Folders found at start whose pid file names a live process this supervisor did not start. */
  readonly foreign = new Set<string>();
  /** Build order of folders built by this process; newer than any found on disk. */
  private readonly buildSeq = new Map<string, number>();
  private seq = 0;

  constructor(private readonly o: VersionFoldersOptions) {}

  /** A new detached worktree for `rev` under versions/; `held`: a folder name that must stay. */
  async create(rev: string, held: (dir: string) => boolean): Promise<string> {
    const { repoPath, git } = this.o;
    const dir = await this.freshDir(rev, held);
    await mkdir(this.o.versionsDir, { recursive: true });
    await git(repoPath, ["worktree", "prune"]);
    await git(repoPath, ["worktree", "add", "--detach", dir, rev]);
    return dir;
  }

  /** `versions/<short-rev>`, or `-2`, `-3`... when that name is held by a folder that must stay. */
  private async freshDir(rev: string, held: (dir: string) => boolean): Promise<string> {
    const short = rev.slice(0, 12);
    for (let n = 1; ; n++) {
      const dir = join(this.o.versionsDir, n === 1 ? short : `${short}-${n}`);
      if (held(dir) || this.foreign.has(dir)) continue;
      if (existsSync(dir)) await this.removeFolder(dir);
      return dir;
    }
  }

  /**
   * Start: every folder under versions/ whose pid file is missing or names a dead process is removed, except
   * the newest built one when its build matches origin (a restart does not rebuild). A live pid keeps its folder.
   * Returns the newest folder: the reused one, else `newest`.
   */
  async sweep(origin: string, newest: string | null, head: (dir: string) => Promise<string>): Promise<string | null> {
    const { log } = this.o;
    const dead: string[] = [];
    for (const dir of await this.folders()) {
      const pid = await this.readPid(dir);
      if (pid !== null && this.pidAlive(pid)) {
        this.foreign.add(dir);
        log.warn("a version folder is still used by a running process; kept", { dir, pid });
      } else dead.push(dir);
    }
    const built = await this.newestBuilt(dead);
    if (built && (await this.builtRev(built)) === origin && (await head(built).catch(() => null)) === origin) {
      newest = built;
      log.info("reusing the newest folder: its build matches origin", { dir: built, rev: origin });
    }
    for (const dir of dead) if (dir !== newest) await this.removeFolder(dir);
    return newest;
  }

  /**
   * Kept: `keep` (folders with a live child, the one building, the migration target) and foreign ones, and the
   * newest folder (or, when it is already kept, the newest built folder not already kept), plus any folder a kept
   * folder links into. Everything else under versions/ is removed, then every install under deps/ no kept folder
   * links to.
   */
  async cleanup(keep: readonly string[], newest: string | null): Promise<void> {
    for (const dir of [...this.foreign]) {
      const pid = await this.readPid(dir);
      if (pid === null || !this.pidAlive(pid)) this.foreign.delete(dir);
    }
    const { depsDir } = this.o;
    const all = await this.folders();
    const kept = new Set<string>([...keep, ...this.foreign]);
    const extra = newest && !kept.has(newest) ? newest : await this.newestBuilt(all.filter((d) => !kept.has(d)));
    if (extra) kept.add(extra);
    const links = await Promise.all([...kept].map((d) => this.linkTarget(d)));
    for (const dir of foldersToRemove(all, kept, links)) await this.removeFolder(dir);
    const used = new Set(links.filter((t): t is string => t !== null && within(t, depsDir)).map((t) => t.slice(depsDir.length + 1).split(sep)[0]!));
    const installs = await readdir(depsDir).catch(() => [] as string[]);
    for (const name of installs) {
      if (used.has(name)) continue;
      this.o.log.info("install removed: no kept folder links to it", { dir: join(depsDir, name) });
      await rm(join(depsDir, name), { recursive: true, force: true });
    }
  }

  /**
   * `git worktree remove --force`, then plain deletion if that failed or left the folder, then
   * `git worktree prune`, so `git worktree list` has no entry for it. A node_modules link is removed, not followed.
   */
  async removeFolder(dir: string | null): Promise<void> {
    if (!dir) return;
    await removeWorktree(this.o.run, { repoPath: this.o.repoPath, env: this.o.env, signal: this.o.signal }, dir);
    this.buildSeq.delete(dir);
    this.o.log.info("folder removed", { dir });
  }

  private async folders(): Promise<string[]> {
    const names = await readdir(this.o.versionsDir).catch(() => [] as string[]);
    return names.sort().map((n) => join(this.o.versionsDir, n));
  }

  /** The newest of `dirs` by build time: those built by this process first, then dist's marker mtime. */
  private async newestBuilt(dirs: readonly string[]): Promise<string | null> {
    let best: { dir: string; key: [number, bigint] } | null = null;
    for (const dir of dirs) {
      let key: [number, bigint];
      const seq = this.buildSeq.get(dir);
      if (seq !== undefined) key = [1, BigInt(seq)];
      else {
        const st = await stat(join(dir, "dist", BUILT_MARKER), { bigint: true }).catch(() => null);
        if (!st) continue;
        key = [0, st.mtimeNs];
      }
      if (!best || key[0] > best.key[0] || (key[0] === best.key[0] && key[1] > best.key[1])) best = { dir, key };
    }
    return best?.dir ?? null;
  }

  private async readPid(dir: string): Promise<number | null> {
    const s = await readFile(join(dir, PID_FILE), "utf8").catch(() => null);
    const pid = s === null ? Number.NaN : Number.parseInt(s.trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  private pidAlive(pid: number): boolean {
    return (this.o.pidAlive ?? defaultPidAlive)(pid);
  }

  /** Where the folder's node_modules link points (absolute), or null. */
  private async linkTarget(dir: string): Promise<string | null> {
    const t = await readlink(join(dir, "node_modules")).catch(() => null);
    return t === null ? null : resolve(dir, t);
  }

  // --- build ---------------------------------------------------------------------------------------------

  /** Links node_modules to the install for the folder's lock file (installing it if new), then `npm run build`. */
  async build(dir: string, rev: string): Promise<boolean> {
    await rm(join(dir, "dist", BUILT_MARKER), { force: true });
    if (!(await this.install(dir, rev))) return false;
    const r = await this.o.exec(dir, ["npm", "run", "build"]);
    if (r.exit_code !== 0) return this.buildFailed(rev, "npm run build", r);
    await writeFile(join(dir, "dist", BUILT_MARKER), rev);
    this.buildSeq.set(dir, ++this.seq);
    this.o.log.info("built", { rev, dir });
    return true;
  }

  /**
   * `deps/<hash of package-lock.json>/node_modules`, shared by every folder with that lock file. A new hash:
   * `npm ci` in the folder, then its node_modules moves into deps/ (through a temp name, so deps/ only ever
   * holds complete installs; a failed `npm ci` leaves nothing there). The folder's node_modules links to it.
   */
  private async install(dir: string, rev: string): Promise<boolean> {
    const lock = await readFile(join(dir, "package-lock.json")).catch(() => Buffer.alloc(0));
    const hash = sha256Hex(lock, 16);
    const dep = join(this.o.depsDir, hash);
    const modules = join(dir, "node_modules");
    if (!existsSync(join(dep, "node_modules"))) {
      await rm(modules, { recursive: true, force: true });
      const r = await this.o.exec(dir, ["npm", "ci"]);
      if (r.exit_code !== 0) {
        await rm(modules, { recursive: true, force: true });
        return this.buildFailed(rev, "npm ci", r);
      }
      const tmp = `${dep}.tmp`;
      await rm(tmp, { recursive: true, force: true });
      await rm(dep, { recursive: true, force: true });
      await mkdir(tmp, { recursive: true });
      await rename(modules, join(tmp, "node_modules"));
      await rename(tmp, dep);
      this.o.log.info("installed", { rev, lock_hash: hash });
    }
    await rm(modules, { recursive: true, force: true });
    await symlink(join(dep, "node_modules"), modules, "dir");
    return true;
  }

  private buildFailed(rev: string, step: string, r: ExecResult): false {
    this.o.log.error("build failed; the running child is untouched and this revision will not be started", {
      rev,
      step,
      exit_code: r.exit_code,
      output_tail: tail(`${r.stdout}${r.stderr}`),
    });
    return false;
  }

  async builtRev(dir: string): Promise<string | null> {
    return readFile(join(dir, "dist", BUILT_MARKER), "utf8").then(
      (s) => s.trim(),
      () => null,
    );
  }
}

/**
 * Removes one worktree folder: `git worktree remove --force <dir>` from the main checkout, deleting the folder
 * directly if that failed or left it behind, then `git worktree prune`. Never follows a node_modules link.
 */
export async function removeWorktree(
  run: CommandRunner,
  o: { repoPath: string; env: Readonly<Record<string, string>>; signal?: AbortSignal },
  dir: string,
): Promise<void> {
  const opts = { cwd: o.repoPath, env: o.env, ...(o.signal ? { signal: o.signal } : {}) };
  const r = await run(["git", "worktree", "remove", "--force", dir], opts);
  if (r.exit_code !== 0 || existsSync(dir)) await rm(dir, { recursive: true, force: true });
  const p = await run(["git", "worktree", "prune"], opts);
  if (p.exit_code !== 0) throw new Error(`git worktree prune failed (exit ${p.exit_code}): ${tail(p.stderr.trim(), 300)}`);
}
