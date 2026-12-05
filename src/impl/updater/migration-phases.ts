// The git-worktree updater's migration phases (design 08-self-update): an update waiting on `npm run migrate`
// moves waiting → draining → drained, then starts its target or goes back to waiting.

import type { Logger } from "../../core/log.js";
import { isBreakingStep, type SupervisorStatus } from "../../interfaces/updater.js";

/**
 * An update waiting on `npm run migrate`. waiting: the old child (if any) keeps claiming while the steps are
 * checked again each poll. draining: every child was asked to drain; none starts. drained: no child is live;
 * the steps may be applied, then a start or cancel request (or auto_migrate) moves on.
 */
export interface Migration {
  /** The built folder to start once the steps are applied. */
  dir: string;
  rev: string;
  steps: string[];
  phase: "waiting" | "draining" | "drained";
  /** auto_migrate failed on this target: no further automatic attempt (a newer commit or `npm run migrate` may). */
  autoFailed?: boolean;
}

/** The options the phases read, live (a test may set applyMigrations after start). */
export interface MigrationOptions {
  log: Logger;
  pendingMigrations?: (dir: string) => Promise<string[] | null>;
  applyMigrations?: (dir: string) => Promise<boolean>;
  autoMigrate?: boolean;
}

/** What the phases need from the updater that runs the children. */
export interface MigrationHost {
  readonly closed: boolean;
  newest: string | null;
  readonly liveCount: number;
  readonly currentDir: string | null;
  isLive(dir: string): boolean;
  ensureChild(): Promise<void>;
  startChild(dir: string, rev: string): Promise<void>;
  /** Asks every live child that is not draining yet to drain; no child claims meanwhile. */
  drainChildren(): void;
  report(state: SupervisorStatus["state"], rev: string): Promise<void>;
  removeFolder(dir: string): Promise<void>;
}

export class MigrationPhases {
  /** The update waiting on `npm run migrate`, if any. */
  migration: Migration | null = null;

  constructor(
    private readonly o: MigrationOptions,
    private readonly host: MigrationHost,
  ) {}

  /**
   * One poll of a pending migration. waiting: check the steps again; none left starts the target (the old child
   * drains as on any update); with auto_migrate or a breaking step, drain every child. A crashed old child restarts
   * meanwhile, unless the crashed one is the target itself. draining: once no child is live, drained. drained: with
   * auto_migrate or a breaking step, apply the steps here; else wait for `npm run migrate` to send start or cancel.
   */
  async step(): Promise<void> {
    const m = this.migration!;
    const { log } = this.o;
    const host = this.host;
    if (m.phase === "waiting") {
      // No check configured, or it could not say: keep waiting for `npm run migrate`.
      const steps = this.o.pendingMigrations ? await this.o.pendingMigrations(m.dir) : null;
      if (steps !== null && steps.length === 0) {
        log.info("migrations applied: starting the waiting revision", { rev: m.rev });
        await this.startTarget();
        return;
      }
      if (steps !== null) m.steps = steps;
      if (this.auto(m)) {
        log.info("auto_migrate: draining every child before the migration", { rev: m.rev, pending: m.steps.join(",") });
        this.drainAll();
      } else {
        if (host.newest !== m.dir) await host.ensureChild();
        await host.report("migration_pending", m.rev);
        return;
      }
    }
    if (m.phase === "draining") {
      if (host.liveCount > 0) {
        await host.report("migration_draining", m.rev);
        return;
      }
      m.phase = "drained";
      log.info("every child exited: ready to migrate", { rev: m.rev });
    }
    await host.report("migration_ready", m.rev);
    if (!this.auto(m) || host.closed) return;
    const ok = this.o.applyMigrations ? await this.o.applyMigrations(m.dir) : false;
    if (ok) await this.startTarget();
    else {
      log.error("auto_migrate: the migration failed; starting the old revision again", { rev: m.rev });
      m.autoFailed = true;
      await this.cancel();
    }
  }

  /** Whether the supervisor drains and applies `m` itself: auto_migrate, or a breaking step (never after it failed). */
  auto = (m: Migration): boolean => !m.autoFailed && (!!this.o.autoMigrate || m.steps.some(isBreakingStep));

  /** Every live child that is not draining yet is asked to drain; no child claims until the migration ends. */
  drainAll(): void {
    this.migration!.phase = "draining";
    this.host.drainChildren();
  }

  /** The migration's target becomes the newest folder and starts; the migration ends. */
  async startTarget(): Promise<void> {
    const m = this.migration!;
    this.migration = null;
    if (this.host.closed) return;
    this.host.newest = m.dir;
    if (this.host.currentDir === m.dir) return;
    await this.host.startChild(m.dir, m.rev);
  }

  /** Back to waiting: the old revision starts again on this poll (the target keeps waiting on its steps). */
  async cancel(): Promise<void> {
    const m = this.migration!;
    m.phase = "waiting";
    if (this.host.newest !== m.dir) await this.host.ensureChild();
    await this.host.report("migration_pending", m.rev);
  }

  /** A waiting target replaced by a newer commit: its folder goes, unless a child runs from it. */
  async drop(): Promise<void> {
    const m = this.migration!;
    this.migration = null;
    if (m.dir === this.host.newest || this.host.isLive(m.dir)) return;
    this.o.log.info("a newer commit replaces the revision waiting on migrate", { rev: m.rev });
    await this.host.removeFolder(m.dir).catch(() => undefined);
  }
}
