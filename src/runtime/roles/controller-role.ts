// The controller role (RFC 0015 §8, M4–M5): what `factory dev` runs. Inbound polls the
// sources and the forge, stores their records and announces them; its normalizer turns them into
// controller.commands; the controller's consumer hands each to the router, which gives each event to the unit that
// accepts its kind. The units (src/controller/units/, discovered) decide; their steps run on the controller's tick.
// Inbound and the bus move on their own TickGenerators.
//
// Outbound is its own role (outbound-role.ts), built here from the same deps so a test that builds only a controller
// still delivers; `runRoles` (supervisor.ts) runs it as its own loop, restarted on a crash. The sync lease is made here and shared: inbound polls under it, the
// sync unit reads it, the outbound role fences synced writes with it. Tests drive the same path one step at a time
// through the tick* methods, which drain the bus, outbound's drain step included.

import {
  BUS_PERIODS, SqlBus, scheduleBus, scheduleComponent, type BusPlugin, type ComponentBus, type SqlBusOptions, type RetryScheduler,
} from "../../bus/index.js";
import {
  CONTROLLER, CONTROLLER_EVENTS, CONTROLLER_EVENT_KINDS, type ControllerContext, type ControllerEvent, type ControllerReader, type ControllerWrite, type Decisions, type ControllerUnits, Kernel, Router, type UnitName, type UnitOperations,
} from "../../controller/index.js";
import type { ControllerDeps } from "../../core/controller-deps.js"; import type { GitHubBudgetStatus } from "../../shared/forge-budget.js";
import type { FactoryConfig } from "../../shared/config-types.js";
import { SyncFences, TickLease, syncLeaseName, syncLeaseOps } from "../../core/lease.js";
import { Listener } from "../../core/listener.js";
import { errorText } from "../../shared/log.js";
import { GITHUB_RATE_LIMIT } from "../../shared/policy.js";
import { LiveSettings } from "../../core/settings.js";
import type { Run, RunId, WorkItemId } from "../../shared/types.js";
import { INBOUND, Inbound, type InboundContext } from "../../inbound/index.js";
import { actionByKey, actionsOf, announce, recordAction } from "../../outbound/index.js";
import { envelope, newMessageId, type Envelope } from "../../shared/envelope.js";
import { TimeBasedTicks } from "../../shared/ticks/plugins/time-based/time-based-tick-generator.js";
import { tickAt, type Tick, type TickGenerator, type TickSource } from "../../shared/ticks/tick-generator.js";
import { CODE_ROOT, forgetOnFailure } from "../../state/index.js";
import { ComponentConsumer } from "../consumer.js";
import { loadHooks, runHooks } from "../hooks/run-hooks.js";
import { SqlHookAudit } from "../hooks/sql-hook-audit.js";
import type { HookDescriptor, HookPoint } from "../../shared/hook.js";
import { loadDescriptors } from "../registry/registry.js";
import { ensureDiscoveredTopicTables } from "../registry/topic-tables.js";
import { OutboundRole, SOLO_CONSUMER, SYNCED, driverOf, roleRegistry } from "./outbound-role.js";

export { checkDispatch } from "./outbound-role.js";

export interface ControllerRoleDeps extends ControllerDeps {
  /**
   * The forge client's budget (`GitHubClient.status`): inbound stores it after each poll, so the status page shows
   * remaining calls, the reset and this process's count. Absent: nothing is stored.
   */
  github_budget?: () => GitHubBudgetStatus | null;
  /** `plugins.bus` and `plugins.ticks`, built by compose through the plugin registry. Absent: `sql` and `time-based`. */
  bus?: BusPlugin;
  ticks?: TickSource;
  /**
   * Hooks (RFC 0015 §8, M10): the names enabled, and the hooks to choose from (absent: the discovered ones), for
   * tests. Absent: the config's `hooks` (none unless the owner lists some), as the worker's `before_run`.
   */
  hooks?: { readonly enabled: readonly string[]; readonly list?: readonly HookDescriptor[] };
  /** This host's cleanup of closed items' leftovers (design 08-cleanup), built by compose. Absent: none runs. */
  cleanup?: CleanupPort;
}

/** The cleanup the `cleanup` unit's step takes (src/cleanup's Cleaner). */
type CleanupPort = Parameters<UnitOperations["cleanup"]["cleanupStep"]>[1];

/** Rounds of relay and consume one manual step runs at most before it leaves the rest to the next. */
const MAX_DRAIN_ROUNDS = 50;
/** The key TTL a controller inbox row gets when its message carries none (design 08-retention, decision 4). */
export const CONTROLLER_INBOX_TTL_MS = 14 * 86_400_000;

let discoveredUnits: Promise<ControllerUnits> | null = null;

/** The components whose handlers this role consumes (its ComponentConsumers in `build`); outbound is the outbound role's. */
const CONSUMED = [INBOUND, CONTROLLER];

/** The discovered controller units, loaded once per process (a failed load is tried again). */
function units(): Promise<ControllerUnits> {
  const load = () => loadDescriptors<ControllerUnits[number]>(CODE_ROOT, "unit").then((l) => l.map((u) => u.descriptor));
  return (discoveredUnits ??= forgetOnFailure(load(), () => (discoveredUnits = null)));
}

/** lease_ms and heartbeat_ms as getters over the live settings, so a change applies at the next renew. */
function leaseTimings(live: LiveSettings): Pick<FactoryConfig, "lease_ms" | "heartbeat_ms"> {
  return { get lease_ms() { return live.config().lease_ms; }, get heartbeat_ms() { return live.config().heartbeat_ms; } };
}

type Prepared = ControllerRoleDeps & { settings: LiveSettings; sync: TickLease | null; fences: SyncFences };

/**
 * The live settings, the sync lease and its fence rules, made once and shared by inbound, the controller units and
 * the outbound role.
 */
function prepare(deps: ControllerRoleDeps): Prepared {
  const settings = deps.settings ?? LiveSettings.fixed(deps.config);
  const sources = deps.sources ?? (deps.source ? [deps.source] : []);
  const synced = sources.some((s) => s.type === SYNCED) || deps.forge?.ref_type === SYNCED;
  const name = syncLeaseName(SYNCED, settings.config().project.key);
  const sync = synced
    ? new TickLease(name, syncLeaseOps(deps.store, name), deps.clock, leaseTimings(settings), deps.replica_id ?? SOLO_CONSUMER, deps.log, SYNCED)
    : null;
  return { ...deps, settings, sync, fences: new SyncFences(sync, deps.store, SYNCED) };
}

interface Wiring {
  readonly inbound: Inbound;
  readonly inboundBus: ComponentBus;
  readonly controllerBus: ComponentBus;
  readonly scheduler: RetryScheduler;
  readonly normalizers: ComponentConsumer<InboundContext>;
  readonly decisions: ComponentConsumer<ControllerContext>;
}

/** The local merge's `who`: the CLI's local identity or the app request's factory user ID. */
type MergeBy = Parameters<UnitOperations["local-merge"]["mergeLocal"]>[1];

type ControllerRouter = Router<Kernel, ControllerEvent, ControllerReader, ControllerWrite>;

export class ControllerRole implements Decisions {
  private readonly role: Prepared;
  /** What every unit shares: the deps, the configured sources, the live settings. */
  readonly kernel: Kernel;
  /** Outbound's own role, built from the same deps: compose runs it beside this one; the outbox step drains it. */
  readonly outbound: OutboundRole;
  private wiring: Promise<Wiring> | undefined;
  private routed: Promise<ControllerRouter> | undefined;

  constructor(deps: ControllerRoleDeps) {
    this.role = prepare(deps);
    this.outbound = new OutboundRole(this.role);
    const db = () => driverOf(this.role.store);
    this.kernel = new Kernel(this.role, {
      record: (a, now) => recordAction(db(), a, now),
      // The intents go out on the controller's bus; wired before its transaction opens.
      announce: async (now) => announce(db(), (await this.wire()).controllerBus, this.role.settings.config().project.key, now, CONTROLLER),
      actions: (ids) => actionsOf(db(), ids),
      byKey: (key) => actionByKey(db(), key),
      emit: async (draft, now) => {
        const bus = (await this.wire()).controllerBus;
        const cause = { id: null, correlation_id: newMessageId(), project_id: this.role.settings.config().project.key, passport_id: null, occurred_at: now };
        await db().transaction((tx) => bus.publish(tx, [envelope(draft, cause, CONTROLLER)]));
      },
    }, { beforeMerge: (subject, passport_id, at) => this.runHooks("before_merge", subject, passport_id, at) });
  }

  /**
   * The enabled hooks of `point` on `subject` (fail closed), each decision audited. The guards already allowed the
   * action at every call site, so the hooks may only refuse it.
   */
  private async runHooks(point: HookPoint, subject: string, passport_id: string | null, at: string): Promise<{ allowed: true } | { allowed: false; reason: string }> {
    const enabled = new Set(this.role.hooks?.enabled ?? this.role.settings.config().hooks ?? []);
    if (enabled.size === 0) return { allowed: true };
    const list = this.role.hooks?.list ?? (await loadHooks()).map((h) => h.descriptor);
    const r = await runHooks({
      input: { point, subject, project_id: this.kernel.project(), passport_id, at },
      hooks: list, enabled, guard: { allowed: true },
      timer: { after: (ms, signal) => this.role.clock.sleep(ms, signal) },
      audit: new SqlHookAudit(driverOf(this.role.store)),
    });
    return r.allowed ? { allowed: true } : { allowed: false, reason: r.reason ?? "refused by a hook" };
  }

  /** Outbound delivered these intents: the outbox unit records them on their items. */
  async deliveryCompleted(intent_ids: readonly string[]): Promise<void> {
    await (await this.router()).unit("outbox").delivered(intent_ids);
  }

  /** A run ended (runs.results): the run-results unit applies it now, as its sweep would. */
  async runFinished(run_id: string): Promise<void> {
    await (await this.router()).unit("run-results").runFinished(run_id as RunId);
  }

  /**
   * The outbox step, then the outbound role's drain at once (tests and the manual ticks): the intents announced,
   * batched, sent, and their results recorded, as the two roles' ticks do over time.
   */
  private async outboxStep(): Promise<void> {
    await (await this.router()).unit("outbox").outboxStep();
    await this.drain(this.tick("outbound-flush"));
  }

  /**
   * The decision loop: each tick_ms the units' `tick` steps, and their `poll` steps once a poll interval passed.
   * Inbound polls the sources and the forge, and the bus delivers their records and the command rows. Outbound is
   * not run here: `outbound.run` runs it on its own signal.
   */
  async run(signal: AbortSignal): Promise<void> {
    const w = await this.wire();
    const r = await this.router();
    const onError = (schedule: string, err: unknown) =>
      this.role.log.error("loop step failed", { step: schedule, error: errorText(err) });
    const ticks = this.role.ticks ?? new TimeBasedTicks();
    const inbound = ticks.create(onError);
    inbound.schedule("intake", () => this.role.settings.config().tick_ms, (t) => w.inbound.tick(t));
    inbound.schedule("consume", BUS_PERIODS.consume, async () => void (await w.normalizers.consume()));
    inbound.schedule("records", BUS_PERIODS.prune, (t) => w.inbound.prune(t));
    scheduleComponent(inbound, w.inboundBus);
    const controller = ticks.create(onError);
    controller.schedule("consume", BUS_PERIODS.consume, async () => void (await w.decisions.consume()));
    scheduleComponent(controller, w.controllerBus);
    const bus = ticks.create(onError);
    scheduleBus(bus, w.scheduler);
    // The units' steps tick on the injected clock, so tests move them by hand.
    const units = ticks.create(onError, this.role.clock);
    this.decide(units, r);
    // The daily retention pass (design 08-retention), tried each poll interval; the store's day mark makes it daily.
    units.schedule("retention", () => this.kernel.cfg.poll_interval_ms, () => this.tickRetention());
    // The close callback and the daily sweep of closed items' leftovers (design 08-cleanup), each poll interval.
    units.schedule("cleanup", () => this.kernel.cfg.poll_interval_ms, () => this.tickCleanup());
    // The label, never the key: log lines and comments name a project by its readable path.
    this.role.log.info("controller started", { project: this.kernel.cfg.project.label });
    await Promise.all([
      units.run(signal), w.inbound.run(signal), inbound.run(signal), controller.run(signal), bus.run(signal),
    ]);
    // Shutting down: hand the sync lease over now instead of after lease_ms.
    await this.role.sync?.release();
  }

  /**
   * The units' steps on one `decide` schedule each tick_ms: the `tick` steps, and the `poll` steps too once a poll
   * interval passed since the last, by the tick's time. One schedule, so a tick's steps run in their order.
   */
  private decide(g: TickGenerator, r: ControllerRouter): void {
    const k = this.kernel;
    let lastPoll = -Infinity;
    // tick_ms is read again before each wait: a change applies from the next tick.
    g.schedule("decide", () => k.cfg.tick_ms, async (t) => {
      await k.live.refresh();
      const now = Date.parse(t.now);
      const due = now - lastPoll >= k.cfg.poll_interval_ms;
      if (due) lastPoll = now;
      await r.tick(due ? ["tick", "poll"] : ["tick"], t);
    });
  }

  /** One intake step: every source and the forge polled now, then their records through the bus to the units. */
  async tickIntake(): Promise<void> {
    await this.role.settings.refresh();
    const w = await this.wire();
    const t = this.tick("intake");
    await w.inbound.tick(t, true);
    await this.drain(t);
    const r = await this.router();
    await this.kernel.guard("sync", () => r.unit("sync").syncStep());
    await r.unit("closes").afterPoll();
    await this.kernel.guard("merge titles", () => r.unit("pr-events").fillMergeTitles());
    await this.outboxStep();
  }

  /** One command step: the command rows after the cursor, through the bus to the units, then their mirrors. */
  async tickCommands(): Promise<void> {
    await this.role.settings.refresh();
    const w = await this.wire();
    const t = this.tick("commands");
    await w.inbound.relayCommands(t);
    await this.drain(t);
    const r = await this.router();
    await r.step("cli mirror", t);
    await this.outboxStep();
  }

  /** Removes inbound records past retention.raw_records_days, as inbound's `records` tick does. */
  async tickRecords(): Promise<void> {
    await (await this.wire()).inbound.prune(this.tick("records"));
  }

  /** One retention step (design 08-retention): today's pass, unless the day is marked or another replica holds it. */
  async tickRetention(): Promise<void> {
    await (await this.router()).unit("retention").retentionStep(this.role.store);
  }

  /** One cleanup step (design 08-cleanup): the close callback, then today's sweep unless marked. Nothing without a cleanup. */
  async tickCleanup(): Promise<void> {
    if (this.role.cleanup) await (await this.router()).unit("cleanup").cleanupStep(this.role.store, this.role.cleanup);
  }

  /**
   * One outbox step (issue #282): every pending thread entry of a configured source type is delivered to its
   * target source once. The only caller of a source's postComment.
   */
  async tickOutbox(): Promise<void> {
    await this.step(async () => undefined);
  }

  async tickRuns(): Promise<void> {
    await this.step((r) => r.unit("run-results").runsStep());
  }

  async tickModelProbe(): Promise<void> {
    await this.step((r) => r.unit("model-probe").probeStep());
  }

  async tickReaper(): Promise<void> {
    await this.step((r) => r.step("reaper", this.tick("reaper")));
  }

  async tickMergeCheck(): Promise<void> {
    await this.step((r) => r.unit("merge-check").mergeCheckStep());
  }

  async tickCoordination(): Promise<void> {
    await this.step((r) => r.unit("coordination").coordinationStep());
  }

  async tickChecks(): Promise<void> {
    await this.step((r) => r.unit("checks-gate").checksStep());
  }

  /** One alarm step (design 05-alarms) with the settings as of this tick. */
  async tickAlarms(): Promise<void> {
    await this.kernel.live.refresh();
    await (await this.router()).unit("alarms").alarmsStep();
  }

  /** One daily improve step (design §7): the current UTC day's improve run, queued once. */
  async tickImprove(): Promise<void> {
    await this.kernel.live.refresh();
    await (await this.router()).unit("improve").improveStep();
  }

  async tickPhases(): Promise<void> {
    await (await this.router()).unit("phases").tickPhases();
  }

  async tickSourceCloses(): Promise<void> {
    await (await this.router()).unit("closes").tickSourceCloses();
  }

  /** The start-up status catch-up (issue #254); false while the request budget defers it. */
  async catchUpStatus(): Promise<boolean> {
    const done = await (await this.router()).unit("outbox").catchUpStatus();
    await this.outboxStep();
    return done;
  }

  /** A finished run's outcome, then the outbox. */
  async applyRun(run: Run): Promise<void> {
    const r = await this.router();
    await r.unit("run-results").apply(run);
    await this.outboxStep();
  }

  /** The local merge (design 05-sources, Local items); returns the refusal, or null when the item merged. */
  async mergeLocal(id: WorkItemId, who: MergeBy, key: string, detail: Record<string, unknown> = {}): Promise<string | null> {
    return (await this.router()).unit("local-merge").mergeLocal(id, who, key, detail);
  }

  /** One event decided at once (tests and the status catch-up path), then the outbox. */
  async handleEvent(e: ControllerEvent): Promise<void> {
    const r = await this.router();
    await r.dispatch(e);
    await this.outboxStep();
  }

  /** A message a unit emitted for itself, back to that unit; a failure is retried by the bus. */
  async receive(m: Envelope): Promise<void> {
    await (await this.router()).receive(m);
  }

  /**
   * One event a source or the forge reported, delivered by the bus (RFC 0015 M4). Throws when its handling failed (a
   * store error, a forge rate limit): the bus retries it with backoff and dead-letters it past its attempts. A
   * streamed record's cursor has moved on, so no next poll would bring it again; every unit is safe to run twice.
   */
  async consumeEvent(e: ControllerEvent): Promise<void> {
    const r = await this.router();
    const failed = await this.kernel.guard(`event:${e.kind}`, () => r.dispatch(e));
    if (failed !== null) throw failed;
  }

  /**
   * One command row (issue #282), delivered by the bus in its stream's order (the commands unit). Throws when its
   * handling failed (a store error): the bus retries it, and the commands after it in its stream wait.
   */
  async consumeCommand(c: Parameters<Decisions["consumeCommand"]>[0]): Promise<void> {
    try {
      await (await this.router()).unit("commands").handleInboxCommand(c);
    } catch (err) {
      this.role.log.error("command failed; retried next tick", { command_seq: c.seq, error: errorText(err) });
      throw err;
    }
  }

  /** One unit's operations, for a test that drives a single step. */
  async unit<N extends UnitName>(name: N): Promise<UnitOperations[N]> {
    return (await this.router()).unit(name);
  }

  /** Settings refreshed, one unit step, then the outbox: the shape of every manual tick. */
  private async step(fn: (r: ControllerRouter) => Promise<unknown>): Promise<void> {
    await this.kernel.live.refresh();
    const r = await this.router();
    await fn(r);
    await this.outboxStep();
  }

  private tick(schedule: string): Tick {
    return tickAt(schedule, 1, this.kernel.nowMs());
  }

  private router(): Promise<ControllerRouter> {
    return (this.routed ??= forgetOnFailure(units().then((list) => {
      const r: ControllerRouter = new Router(list, this.kernel, {
        kinds: CONTROLLER_EVENT_KINDS,
        messages: Object.keys(CONTROLLER_EVENTS.messages),
        guard: async (what, fn) => void (await this.kernel.guard(what, fn)),
        reader: this.kernel.reader,
        commit: (d) => this.kernel.commit(d),
        now: () => this.tick("event"),
      });
      const problems = r.problems();
      if (problems.length > 0) throw new Error(`controller units are broken: ${problems.join("; ")}`);
      return r;
    }), () => (this.routed = undefined)));
  }

  /** Relays and consumes until nothing moves: what the role's ticks do over time, done at once. */
  private async drain(t: Tick): Promise<void> {
    const w = await this.wire();
    for (let round = 0; round < MAX_DRAIN_ROUNDS; round++) {
      await w.scheduler.release(t);
      let moved = await w.inboundBus.relay(t);
      moved += await w.normalizers.consume();
      moved += await w.inboundBus.relay(t);
      moved += await w.decisions.consume();
      moved += await w.controllerBus.relay(t);
      moved += await this.outbound.drain(t);
      if (moved === 0) return;
    }
  }

  /** The wiring, built once; a failed build (a transient store error) is built again on the next call. */
  private wire(): Promise<Wiring> {
    return (this.wiring ??= forgetOnFailure(this.build(), () => (this.wiring = undefined)));
  }

  private async build(): Promise<Wiring> {
    const d = this.role;
    const db = driverOf(d.store);
    const dialect = db.dialect.name;
    const r = await roleRegistry(CONSUMED);
    const topics = r.topics.map((t) => t.descriptor);
    await ensureDiscoveredTopicTables(dialect, db, CODE_ROOT);
    const consumerId = d.replica_id ?? SOLO_CONSUMER;
    const bus = d.bus ?? new SqlBus();
    const inboundBus = bus.component({ db, component: INBOUND, topics, consumerId });
    // A controller message with no key TTL (but a dead letter) is deduped for 14 days, so its inbox row expires (design 08-retention).
    const controllerOptions: SqlBusOptions = { db, component: CONTROLLER, topics, consumerId, inboxTtlMs: CONTROLLER_INBOX_TTL_MS };
    const controllerBus = bus.component(controllerOptions);
    const owner = d.replica_id ?? `controller:${Math.random().toString(36).slice(2, 12)}`;
    const inbound = new Inbound({
      db,
      dialect,
      bus: inboundBus,
      sources: d.sources ?? (d.source ? [d.source] : []),
      forge: d.forge ?? null,
      config: () => {
        const c = d.settings.config();
        return { poll_interval_ms: c.poll_interval_ms, raw_records_days: c.retention.raw_records_days, project_key: c.project.key };
      },
      sync: d.sync ? { lease: d.sync, type: SYNCED } : null,
      forgePaused: async () => (await d.store.getClaimPause(GITHUB_RATE_LIMIT)) !== null,
      ...(d.github_budget ? { budget: d.github_budget } : {}),
      ...(d.refresh_forge_budget ? { refreshBudget: d.refresh_forge_budget } : {}),
      ...(d.replica_id ? { replica_id: d.replica_id } : {}),
      // Each stream source gets its own listener; its store lease (per source type) lets only one replica subscribe.
      listen: (source, signal) =>
        new Listener({ store: d.store, source, clock: d.clock, config: leaseTimings(d.settings), log: d.log, owner }).run(signal),
      log: d.log,
    });
    const w: Wiring = {
      inbound,
      inboundBus,
      controllerBus,
      scheduler: bus.scheduler(db, topics),
      normalizers: new ComponentConsumer<InboundContext>({
        db, bus: inboundBus, registry: r, component: INBOUND, transactional: true,
        context: (tx, emit) => ({ tx: tx!, emit }),
      }),
      decisions: new ComponentConsumer<ControllerContext>({
        db, bus: controllerBus, registry: r, component: CONTROLLER, transactional: false,
        context: (_tx, emit) => ({
          db, emit, decisions: this,
          recordAlert: async (alert, dedupe_ms) => {
            const scan = alert.detail === null ? null : await d.scanner.scan("ui", alert.detail);
            await d.store.recordAlert({ ...alert, detail: scan?.clean ? alert.detail : null }, dedupe_ms);
          },
        }),
      }),
    };
    // Before anything relays: a handler new to a topic starts after what the topic holds now (design 10).
    for (const c of [w.normalizers, w.decisions]) await c.subscribe();
    await this.outbound.ready();
    return w;
  }
}
