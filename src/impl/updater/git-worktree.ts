import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../../interfaces/clock.js";
import { CodeOrigin, type CodeOriginOptions } from "./code-origin.js";
import type { ExecResult } from "../../shared/sandbox.js";
import {
  CODE_ROOT_ENV, CODE_VERSION_ENV, CONFIG_ENV, type ChildHandle, MIGRATION_PENDING,
  type ChildLauncher, type CommandRunner, type RoleStates, SUPERVISED_ENV, type SupervisorStatus, type Updater, WORKER_INDEX_BASE_ENV,
} from "../../shared/updater.js";
import { BUILT_MARKER, PID_FILE, VersionFolders, tail } from "./version-folders.js";
import { SupervisorIo } from "./supervisor-io.js";
import { type Migration, MigrationPhases } from "./migration-phases.js"; import { DRAIN_MARGIN_MS } from "../../shared/updater.js";

/**
 * Files whose change needs a build and a restart. Anything else (docs) only moves the newest folder.
 * web/ is the status app that `npm run build` (scripts/build.mjs) builds into web/dist (design §9).
 */
export function isCodePath(file: string): boolean {
  return (
    file.startsWith("src/") ||
    file.startsWith("web/") ||
    file.startsWith("prompts/") ||
    file === "package.json" ||
    file === "package-lock.json" ||
    file === "factory.config.json" ||
    file === "scripts/build.mjs" ||
    /^tsconfig[^/]*\.json$/.test(file)
  );
}

/** baseBranch, local and fetchIntervalMs (which revision to follow): see CodeOrigin. */
export interface GitWorktreeOptions extends CodeOriginOptions {
  /** The main (code) checkout: state root, and the repository whose origin/<base> the version folders follow. */
  repoPath: string;
  /** `<state_dir>`: versions/ and deps/ live here unless set below. */
  stateDir: string;
  /** `<state_dir>/versions`: one detached worktree per version, `versions/<short-rev>`. */
  versionsDir?: string;
  /** `<state_dir>/deps`: node_modules installs, `deps/<hash of package-lock.json>/node_modules`. */
  depsDir?: string;
  run: CommandRunner;
  launcher: ChildLauncher;
  clock: Clock;
  /** Environment for git and npm (`baseEnv()`): no secrets. */
  env: Readonly<Record<string, string>>;
  /** A draining child gets this plus DRAIN_MARGIN_MS before it is hard-stopped. */
  runTimeoutMs: number;
  childArgs?: readonly string[];
  /** Where to write the SupervisorStatus for the status page; none: not written. */
  statusFile?: string;
  /** Whether a pid names a live process (the orphan sweep). Default: `process.kill(pid, 0)`. */
  pidAlive?: (pid: number) => boolean;
  /**
   * The pending `npm run migrate` steps of a built folder's code against the store (its `migrate --status
   * --json`): names, [] when none, null when it could not say (an older revision without the command). Absent:
   * no check, a new revision starts at once.
   */
  pendingMigrations?: (dir: string) => Promise<string[] | null>;
  /** Applies a folder's migrations (`migrate`); true on success. Used only with `autoMigrate`. */
  applyMigrations?: (dir: string) => Promise<boolean>;
  /** `updater.auto_migrate`: drain, migrate and start without an owner command. Default off; breaking steps always do. */
  autoMigrate?: boolean;
  /** `<state_dir>/supervisor-request.json`, written by `npm run migrate`; read and removed on each poll. */
  requestFile?: string;
  /**
   * The external config (`--config` / FACTORY_CONFIG), absolute: every child gets it as FACTORY_CONFIG and its
   * block size comes from it. Absent: each child reads its own folder's factory.config.json.
   */
  configFile?: string;
}

/** One child this supervisor started, and the folder and worker index block it runs with. */
interface Live {
  child: ChildHandle;
  dir: string;
  rev: string;
  /** Worker indexes [base, base + size). */
  base: number;
  size: number;
  draining: boolean;
  /** Cancels the drain's hard-stop timer when the child exits. */
  timer: AbortController | null;
  /** The child's loop states as it last reported them (ROLE_MESSAGE). */
  roles: RoleStates | null;
}

/**
 * Runs the factory from built versions of origin/<base_branch>, each in its own detached worktree under
 * `<state_dir>/versions/`, and moves it forward start-then-drain. On a code change: fetch, build the new
 * revision in a new folder while the old child keeps claiming, and only if that build succeeded: start the new
 * child at once and ask every older child to drain. An old child finishes its in-flight runs from its own
 * folder and exits by itself; it is hard-stopped only after run_timeout_ms plus the margin. poll never waits
 * for an old child. A failed build never touches a running child. The main checkout is only fast-forwarded
 * (when on the base branch and clean); nothing else is done to it.
 *
 * Which revision (CodeOrigin, design 08-self-update): self-hosting follows the local base branch (no GitHub plugin) or
 * origin/<base>; a separate code checkout its origin/main, fetched once per code update interval.
 *
 * With serveUi() it also runs the status page from the claiming child's folder and swaps it on each new revision.
 *
 * One supervisor per state directory is assumed: index blocks and the live set are kept in this process.
 */
export class GitWorktreeUpdater implements Updater {
  readonly mode = "supervised" as const;
  /** Every child started here that has not exited: the claiming one and any draining ones. */
  private live: Live[] = [];
  /** The newest child: the one that claims. */
  private current: Live | null = null;
  /** The folder the claiming child runs (or restarts) from. */
  private newest: string | null = null;
  /** A folder being created or built: never removed meanwhile. */
  private building: string | null = null;
  /** Children we asked to stop on shutdown: their exit is not a crash. */
  private readonly stopping = new WeakSet<ChildHandle>();
  /** A revision whose build failed: not built again until the next change. */
  private failedRev: string | null = null;
  /** The origin revision the main checkout was last tried against (one attempt, one log line per commit). */
  private mainTriedFor: string | null = null;
  private closed = false;
  private readonly abort = new AbortController();
  private runningRev: string | null = null; // the revision the claiming child was started from
  private previousRev: string | null = null; // the one that start replaced (previous_rev); null: none yet
  /** `factory ui`'s arguments when this supervisor also runs the status page (serveUi); null: it does not. */
  private uiArgs: readonly string[] | null = null;
  /** The status page child and the folder it serves from. */
  private ui: { child: ChildHandle; dir: string } | null = null;
  private readonly origin: CodeOrigin;
  private readonly folders: VersionFolders;
  private readonly io: SupervisorIo;
  private readonly phases: MigrationPhases;

  constructor(private readonly o: GitWorktreeOptions) {
    this.origin = new CodeOrigin(o, (args) => this.git(o.repoPath, args), (cmd) => this.exec(o.repoPath, cmd), () => o.clock.now().getTime());
    this.folders = new VersionFolders({
      repoPath: o.repoPath, versionsDir: this.versionsDir, depsDir: this.depsDir, run: o.run, env: o.env, log: o.log, signal: this.abort.signal,
      ...(o.pidAlive ? { pidAlive: o.pidAlive } : {}), exec: (cwd, cmd) => this.exec(cwd, cmd), git: (cwd, args) => this.git(cwd, args),
    });
    this.io = new SupervisorIo(o, this.origin);
    const self = this; // the host reads this updater's state live
    this.phases = new MigrationPhases(o, {
      get closed() { return self.closed; },
      get newest() { return self.newest; },
      set newest(dir) { self.newest = dir; },
      get liveCount() { return self.live.length; },
      get currentDir() { return self.current?.dir ?? null; },
      isLive: (dir) => this.live.some((l) => l.dir === dir),
      ensureChild: () => this.ensureChild(),
      startChild: (dir, rev) => this.startChild(dir, rev),
      drainChildren: () => {
        for (const l of this.live) if (!l.draining) this.drain(l);
        this.current = null;
      },
      report: (state, rev) => this.report(state, rev),
      removeFolder: (dir) => this.folders.removeFolder(dir),
    });
  }

  get drainTimeoutMs(): number {
    return this.o.runTimeoutMs + DRAIN_MARGIN_MS;
  }

  private get versionsDir(): string {
    return this.o.versionsDir ?? join(this.o.stateDir, "versions");
  }

  private get depsDir(): string {
    return this.o.depsDir ?? join(this.o.stateDir, "deps");
  }

  private get migration(): Migration | null {
    return this.phases.migration;
  }

  childPid(): number | null {
    return this.current?.child.pid ?? null;
  }

  childPids(): number[] {
    return [...this.live.map((l) => l.child.pid), ...(this.ui ? [this.ui.child.pid] : [])];
  }

  /**
   * Also run the status page (`factory ui`, `args`) as a child, from the claiming child's folder: on each new
   * revision the old one stops and a new one starts from the new folder (drain-and-swap: the port is free
   * before the new one binds), and one that exits by itself starts again on the next poll. Call before start().
   */
  serveUi(args: readonly string[] = ["ui"]): void {
    this.uiArgs = args;
  }

  async start(): Promise<void> {
    const origin = await this.origin.revision();
    await this.fastForwardMain(origin);
    this.newest = await this.folders.sweep(origin, this.newest, (dir) => this.head(dir));
    if (!this.newest) {
      this.o.log.info("creating a version folder", { rev: origin });
      this.newest = await this.create(origin);
    }
    await this.ensureChild();
    await this.syncUi();
    if (!this.closed) await this.cleanup();
  }

  async check(): Promise<string | null> {
    const origin = await this.origin.revision();
    await this.fastForwardMain(origin);
    if (origin === this.failedRev) return null;
    if (this.migration?.rev === origin) return null;
    if (this.newest && (await this.head(this.newest)) === origin) return null;
    return origin;
  }

  async poll(): Promise<void> {
    if (this.closed) return;
    await this.readRequest();
    const target = await this.check();
    if (target && !this.closed) {
      // A newer commit replaces a waiting target (it is built and checked instead); a migration under way
      // (draining or drained) finishes on its own target first.
      if (this.migration?.phase === "waiting") await this.phases.drop();
      if (!this.migration) await this.update(target);
    }
    if (this.migration) await this.phases.step();
    else await this.ensureChild();
    await this.syncUi();
    if (!this.closed) await this.cleanup();
    if (!this.closed) await this.io.refreshBehind(this.runningRev, (state, target, error) => this.report(state, target, error));
  }
  /**
   * The status page child follows the claiming child's folder: none yet (or it exited) starts one; one on an
   * older folder is stopped first, then the new one starts. With no claiming child (a migration drained every
   * child) the page keeps serving from where it is: it only reads the store.
   */
  private async syncUi(): Promise<void> {
    const args = this.uiArgs;
    const dir = this.current?.dir ?? null;
    if (this.closed || args === null || dir === null || this.ui?.dir === dir) return;
    const { log } = this.o;
    if (this.ui) {
      log.info("stopping the status page child: a new revision serves it", { pid: this.ui.child.pid, dir: this.ui.dir });
      const old = this.ui;
      await this.stop(old.child);
      if (this.ui === old) this.ui = null;
      if (this.closed) return;
    }
    const child = this.o.launcher.launch({
      entry: join(dir, "dist", "main.js"),
      args,
      cwd: this.o.repoPath,
      env: { [CODE_ROOT_ENV]: dir, [SUPERVISED_ENV]: "1", ...(this.o.configFile ? { [CONFIG_ENV]: this.o.configFile } : {}) },
    });
    const ui = { child, dir };
    this.ui = ui;
    log.info("status page child started", { pid: child.pid, dir });
    void child.exited.then((code) => {
      if (this.ui === ui) this.ui = null;
      if (this.stopping.has(child) || this.closed) return;
      log.warn("status page child exited; starting it again on the next poll", { pid: child.pid, exit_code: code, error: child.lastError ?? null });
    });
  }

  /** The current migration, for tests and the status file. */
  migrationState(): Readonly<Migration> | null {
    return this.migration;
  }

  /** Reads and removes `npm run migrate`'s or the dashboard's request, if any, and acts on it. */
  private async readRequest(): Promise<void> {
    const action = await this.io.takeRequest();
    const { log } = this.o;
    if (action === "drain") {
      if (!this.migration) {
        // No update waits: migrate on the running revision (its own code needs the steps, or a crash loop).
        const dir = this.newest;
        const rev = dir ? await this.head(dir).catch(() => null) : null;
        if (!dir || !rev) return;
        this.phases.migration = { dir, rev, steps: [], phase: "waiting" };
      }
      if (this.migration!.phase === "waiting") {
        log.info("npm run migrate asked for a drain", { rev: this.migration!.rev });
        this.phases.drainAll();
      }
    } else if (action === "start" && this.migration && this.migration.phase !== "waiting") {
      if (this.live.length > 0) return; // still draining: the request comes again
      log.info("npm run migrate applied the steps: starting the waiting revision", { rev: this.migration.rev });
      await this.phases.startTarget();
    } else if (action === "cancel" && this.migration && this.migration.phase !== "waiting") {
      log.warn("npm run migrate failed: starting the old revision again", { rev: this.migration.rev });
      await this.phases.cancel();
    } else if (action === "start" && !this.migration && this.live.length === 0) {
      log.info("start request: no child is live; starting one"); // the dashboard's Start: a failed build of the newest head is tried again
      if (this.newest && this.failedRev === (await this.head(this.newest).catch(() => null))) this.failedRev = null;
      await this.ensureChild();
    } else if (action === "restart" && !this.migration && this.current && this.newest) {
      const head = await this.head(this.newest); // the dashboard's Restart now: a new child from the current (built) folder, then the old one drains
      if ((await this.folders.builtRev(this.newest)) !== head) return log.warn("restart request ignored: the current version folder is not built", { rev: head });
      log.info("restart request: starting a child from the current version folder", { rev: head, dir: this.newest });
      await this.startChild(this.newest, head);
    } else if (action) log.warn("supervisor request ignored", { action });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    const all = [...this.live];
    for (const l of all) l.timer?.abort();
    const children = [...all.map((l) => l.child), ...(this.ui ? [this.ui.child] : [])];
    if (children.length) this.o.log.info("stopping every live child", { pids: children.map((c) => c.pid).join(",") });
    await Promise.all(children.map((c) => this.stop(c)));
    this.current = null;
    this.ui = null;
    await this.report("stopped", null);
  }

  /** SIGTERM, then SIGKILL if it has not exited within the drain timeout. Resolves once it exited. */
  private async stop(child: ChildHandle): Promise<void> {
    this.stopping.add(child);
    child.kill("SIGTERM");
    if (await this.waitExit(child)) return;
    this.o.log.error("child did not exit after SIGTERM within the drain timeout; hard stop", {
      pid: child.pid,
      timeout_ms: this.drainTimeoutMs,
    });
    child.kill("SIGKILL");
    await child.exited;
  }

  /** Moves to `target`: docs-only moves the newest folder; a code change builds a new folder and starts it. */
  private async update(target: string): Promise<void> {
    const { repoPath, log } = this.o;
    const newest = this.newest;
    if (!newest) {
      this.newest = await this.create(target);
      return; // ensureChild (next in poll) builds and starts it
    }
    const current = await this.head(newest);
    if (!(await this.isAncestor(current, target))) {
      log.error("origin is not a fast-forward of the newest folder; not updating", { current, rev: target });
      this.failedRev = target;
      return;
    }
    const files = (await this.git(repoPath, ["diff", "--name-only", current, target])).split("\n").filter(Boolean);
    if (!files.some(isCodePath)) {
      // Only the newest folder moves: an older child never sees files change under it.
      const built = await this.folders.builtRev(newest);
      await this.git(newest, ["merge", "--ff-only", "--quiet", target]);
      if (built === current) await writeFile(join(newest, "dist", BUILT_MARKER), target);
      log.info("docs-only change: newest folder moved, children untouched", { rev: target, dir: newest });
      return;
    }
    log.info("code change: building the new revision in its own folder", { rev: target, pid: this.childPid() });
    await this.report("building", target);
    let dir: string | null = null;
    let ok = false;
    try {
      dir = await this.create(target);
      this.building = dir;
      ok = await this.folders.build(dir, target);
    } finally {
      this.building = null;
    }
    if (!ok) {
      this.failedRev = target;
      await this.report("build_failed", target);
      await this.folders.removeFolder(dir).catch((err: unknown) =>
        log.warn("could not remove the failed build's folder", { dir, error: err instanceof Error ? err.message.slice(0, 200) : "unknown" }),
      );
      return;
    }
    if (this.closed) return;
    const pending = this.o.pendingMigrations ? await this.o.pendingMigrations(dir!) : null;
    if (pending && pending.length > 0) {
      // Before the drain: the old child keeps claiming until `npm run migrate` (or auto_migrate) moves on.
      const m: Migration = { dir: dir!, rev: target, steps: pending, phase: "waiting" };
      this.phases.migration = m;
      log.info("the new revision needs npm run migrate; the running child stays", { rev: target, pending: pending.join(",") });
      if (!this.phases.auto(m)) await this.report("migration_pending", target);
      return;
    }
    this.newest = dir;
    await this.startChild(dir, target);
  }

  /** Starts a child from the newest folder when none claims, building it first if needed. */
  private async ensureChild(): Promise<void> {
    if (this.closed || this.current || !this.newest) return;
    const dir = this.newest;
    const head = await this.head(dir);
    if ((await this.folders.builtRev(dir)) !== head) {
      if (head === this.failedRev) return;
      this.building = dir;
      let ok = false;
      try {
        ok = await this.folders.build(dir, head);
      } finally {
        this.building = null;
      }
      if (!ok) {
        this.failedRev = head;
        return;
      }
    }
    if (this.closed) return;
    await this.startChild(dir, head);
  }

  /** Launches a child from `dir` with its own worker index block, then asks every older child to drain. */
  private async startChild(dir: string, rev: string): Promise<void> {
    const { launcher, repoPath, log } = this.o;
    const size = await this.blockSize(dir);
    if (this.closed) return; // shutdown took its list of children: start none after it
    const base = this.freeBase(size);
    const child = launcher.launch({
      entry: join(dir, "dist", "main.js"),
      args: this.o.childArgs ?? ["dev"],
      cwd: repoPath,
      env: {
        [CODE_ROOT_ENV]: dir, [SUPERVISED_ENV]: "1", [WORKER_INDEX_BASE_ENV]: String(base), [CODE_VERSION_ENV]: rev,
        ...(this.o.configFile ? { [CONFIG_ENV]: this.o.configFile } : {}),
      },
    });
    const started: Live = { child, dir, rev, base, size, draining: false, timer: null, roles: null };
    child.onRoles?.((roles) => {
      started.roles = roles;
      if (this.current === started && !this.closed) void this.io.rolesChanged((state, target, error) => this.report(state, target, error));
    });
    const older = this.live.filter((l) => !l.draining);
    this.live.push(started);
    this.current = started;
    if (this.runningRev !== rev) [this.previousRev, this.runningRev] = [this.runningRev ?? this.previousRev, rev];
    void child.exited.then((code) => this.onExit(started, code));
    log.info("child started", { pid: child.pid, rev, dir, worker_index_base: base, workers: size });
    // In the same synchronous step as the launch, so a shutdown sees either no new child or every drain.
    for (const old of older) this.drain(old);
    await writeFile(join(dir, PID_FILE), `${child.pid}\n`).catch((err: unknown) =>
      log.warn("could not write the pid file", { dir, error: err instanceof Error ? err.message.slice(0, 200) : "unknown" }),
    );
    await this.report("running", null);
    await this.syncUi();
  }

  /** Asks an old child to drain; it exits by itself after its in-flight runs. Hard stop only on timeout. Never awaited. */
  private drain(old: Live): void {
    const { log, clock } = this.o;
    if (this.closed) return; // shutdown stops it instead
    old.draining = true;
    log.info("drain requested", { pid: old.child.pid, rev: old.rev });
    old.child.requestDrain();
    const timer = new AbortController();
    old.timer = timer;
    clock.sleep(this.drainTimeoutMs, timer.signal).then(
      () => {
        if (!this.live.includes(old)) return;
        log.error("old child did not exit within the drain timeout; hard stop", { pid: old.child.pid, timeout_ms: this.drainTimeoutMs });
        old.child.kill("SIGKILL");
      },
      () => undefined,
    );
  }

  private onExit(l: Live, code: number | null): void {
    const { log } = this.o;
    this.live = this.live.filter((x) => x !== l);
    l.timer?.abort();
    if (this.current === l) this.current = null;
    if (this.stopping.has(l.child)) return;
    if (l.draining) {
      log.info("old child drained and exited", { pid: l.child.pid, rev: l.rev, acknowledged: l.child.drainAcknowledged, exit_code: code });
      if (!this.closed && this.current) void this.report("running", null);
      return;
    }
    if (l.child.lastErrorCode === MIGRATION_PENDING && !this.closed) {
      // Its store refused to open: restarting would loop. It waits on `npm run migrate` like a pending update.
      this.phases.migration ??= { dir: l.dir, rev: l.rev, steps: [], phase: "waiting" };
      void this.report("migration_pending", l.rev, l.child.lastError);
      log.warn("child exited: schema or data steps pending; waiting for npm run migrate", { pid: l.child.pid, rev: l.rev });
      return;
    }
    const reason = l.child.lastError ?? `exit code ${code}`;
    this.io.restarted(this.o.clock.now().toISOString(), reason);
    if (!this.closed) void this.report("crashed", null, reason);
    log.warn("child exited unexpectedly; restarting on the next poll", { pid: l.child.pid, exit_code: code });
  }

  /** The lowest block of `size` worker indexes that no live child uses. */
  private freeBase(size: number): number {
    for (let b = 0; ; b++) {
      if (this.live.every((l) => b + size <= l.base || b >= l.base + l.size)) return b;
    }
  }

  /**
   * The child's slot count from the file its child reads (the external config, else the folder's
   * factory.config.json): `max_workers` when it is a valid integer of at least `workers`, else `workers`.
   * Absent or invalid: 1.
   */
  private async blockSize(dir: string): Promise<number> {
    try {
      const file = JSON.parse(await readFile(this.o.configFile ?? join(dir, "factory.config.json"), "utf8")) as { workers?: unknown; max_workers?: unknown };
      const ok = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;
      const workers = ok(file.workers) ? file.workers : 1;
      return ok(file.max_workers) && file.max_workers >= workers ? file.max_workers : workers;
    } catch {
      return 1;
    }
  }

  /** Writes the status file with the children's facts (supervisor-io). */
  private async report(state: SupervisorStatus["state"], target: string | null, error: string | null = null): Promise<void> {
    await this.io.report(state, target, error, {
      now: this.o.clock.now().toISOString(), rev: this.runningRev, previousRev: this.previousRev, childPid: this.childPid(),
      drainingPids: this.live.filter((l) => l.draining).map((l) => l.child.pid), pending: this.migration?.steps ?? null,
      roles: this.current?.roles ?? null,
    });
  }

  /** True if the child exited within the drain timeout. */
  private async waitExit(child: ChildHandle): Promise<boolean> {
    const timer = new AbortController();
    const exited = await Promise.race([
      child.exited.then(() => true),
      this.o.clock.sleep(this.drainTimeoutMs, timer.signal).then(
        () => false,
        () => true,
      ),
    ]);
    timer.abort();
    return exited;
  }

  /** A new detached worktree for `rev`; a name held by the newest folder or a live child is skipped. */
  private create(rev: string): Promise<string> {
    return this.folders.create(rev, (d) => d === this.newest || this.live.some((l) => l.dir === d));
  }

  /** Removes every folder and install no child, build, migration or newest folder needs (version-folders). */
  private async cleanup(): Promise<void> {
    const keep = [...this.live.map((l) => l.dir), ...(this.ui ? [this.ui.dir] : [])];
    if (this.building) keep.push(this.building);
    if (this.migration) keep.push(this.migration.dir);
    await this.folders.cleanup(keep, this.newest);
  }

  // --- git -----------------------------------------------------------------------------------------------

  /**
   * `git pull --ff-only` semantics for the main checkout, once per new origin commit: only on the base branch
   * and with an empty `git status --porcelain`; never with `local`. Never checks out, stashes, resets or switches branches.
   */
  private async fastForwardMain(origin: string): Promise<void> {
    const { repoPath, baseBranch, log } = this.o;
    if (this.o.local || this.mainTriedFor === origin) return;
    this.mainTriedFor = origin;
    if ((await this.head(repoPath)) === origin) return;
    const skip = (reason: string) => log.info("main checkout not fast-forwarded", { reason, rev: origin });
    const branch = (await this.git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (branch !== baseBranch) return skip(`not on base branch ${baseBranch}`);
    if ((await this.git(repoPath, ["status", "--porcelain"])).trim()) return skip("dirty: uncommitted changes");
    const r = await this.exec(repoPath, ["git", "merge", "--ff-only", "--quiet", `origin/${baseBranch}`]);
    if (r.exit_code !== 0) return skip(`ff failed: ${tail(r.stderr.trim(), 300)}`);
    log.info("main checkout fast-forwarded", { rev: origin });
  }

  private async head(dir: string): Promise<string> {
    return (await this.git(dir, ["rev-parse", "HEAD"])).trim();
  }

  private async isAncestor(a: string, b: string): Promise<boolean> {
    const r = await this.exec(this.o.repoPath, ["git", "merge-base", "--is-ancestor", a, b]);
    if (r.exit_code === 0) return true;
    if (r.exit_code === 1) return false;
    throw new Error(`git merge-base failed (exit ${r.exit_code}): ${tail(r.stderr, 300)}`);
  }

  private async git(cwd: string, args: string[]): Promise<string> {
    const r = await this.exec(cwd, ["git", ...args]);
    if (r.exit_code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.exit_code}): ${tail(r.stderr.trim(), 300)}`);
    return r.stdout;
  }

  private exec(cwd: string, cmd: readonly string[]): Promise<ExecResult> {
    return this.o.run(cmd, { cwd, env: this.o.env, signal: this.abort.signal });
  }
}
