// The outbound role (RFC 0015 §8, M7): outbound's bus, its sender and its aggregator consumer, and the loop that
// moves them (`consume`, `outbound-flush` and the relay). It runs in the same process as the controller role, on its
// own signal, so outbound stops and starts apart from the decisions; the intents announced while it is stopped wait
// on the bus and go out once it runs again. Separate processes are still open (docs/architecture-open-items.md).
//
// The controller role builds it from its own deps and the sync lease's fence checks, and runs its drain step right
// after each outbox step (tests and the manual ticks).

import { BUS_PERIODS, SqlBus, scheduleComponent, type EventBus, type Inbox, type Relay } from "../../bus/index.js";
import { CONTROLLER } from "../../controller/index.js";
import type { ControllerDeps } from "../../core/controller-deps.js";
import type { SyncFences } from "../../core/lease.js";
import { errorText } from "../../core/log.js";
import type { LiveSettings } from "../../core/settings.js";
import { INBOUND } from "../../inbound/index.js";
import {
  GIT_TARGET, LOCAL_GIT_HOST, OUTBOUND, TACIT_TARGET, OUTBOUND_FLUSH_MS, Outbound, type OutboundContext, buildTargets, localGit, policyFor,
} from "../../outbound/index.js";
import type { SourceType } from "../../shared/types.js";
import { TimeBasedTicks } from "../../shared/ticks/plugins/time-based/time-based-tick-generator.js";
import type { Tick } from "../../shared/ticks/tick-generator.js";
import { CODE_ROOT, type SqlDriver, forgetOnFailure } from "../../state/index.js";
import { ComponentConsumer } from "../consumer.js";
import { loadRegistry, type Registry } from "../registry/registry.js";
import { ensureDiscoveredTopicTables } from "../registry/topic-tables.js";
import type { ControllerRoleDeps } from "./controller-role.js";

/** The forge's source type: the one synced type (design 05-coordination). */
export const SYNCED: SourceType = "github_issue";
/** The bus consumer id with no replica_id (tests, a solo process): such roles in one process act as one replica. */
export const SOLO_CONSUMER = "controller";

/**
 * Every component a role in this process consumes: the controller role's inbound and controller, the outbound role's
 * outbound. Read at call time: the runtime index exports this module, and the controller's kernel imports that index.
 */
const roleComponents = (): readonly string[] => [INBOUND, CONTROLLER, OUTBOUND];

export type ComponentBus = EventBus & Inbox & Relay;

let discovered: Promise<Registry> | null = null;

/** The discovered handlers and topics, loaded once per process; startup refuses a dispatch broken for `consumed`. */
export async function roleRegistry(consumed: readonly string[]): Promise<Registry> {
  return checkDispatch(await (discovered ??= forgetOnFailure(loadRegistry(CODE_ROOT), () => (discovered = null))), consumed);
}

const componentOf = (file: string): string => file.split("/")[0]!;

/**
 * `r`, or a throw naming every dispatch problem of the handlers a role consumes (RFC 0015 §6.2): each type they accept
 * is on a topic, a command among them has exactly one handler in the whole registry, a command on a topic of `consumed`
 * has one at all, and no handler sits outside every role's components (every role refuses that one). Another role's
 * handlers are that role's check. With no `consumed`, all three components: the whole registry.
 */
export function checkDispatch(r: Registry, consumed: readonly string[] = roleComponents()): Registry {
  const all = roleComponents();
  const problems = new Set<string>();
  const command = (type: string) => {
    const n = r.handlersFor(type).length;
    if (n !== 1) problems.add(`command ${type} has ${n} handlers; a command needs exactly one`);
  };
  for (const h of r.handlers) {
    const component = componentOf(h.file);
    if (!all.includes(component)) {
      problems.add(`handler ${h.descriptor.name} (${h.file}) is in ${component}, which no role consumes (${all.join(", ")})`);
    } else if (!consumed.includes(component)) continue;
    for (const type of h.descriptor.accepts) {
      if (r.topicOf(type) === null) problems.add(`message type ${type} is accepted by a handler but declared on no topic`);
      else if (r.kindOf(type) === "command") command(type);
    }
  }
  for (const t of r.topics) {
    if (!consumed.includes(t.descriptor.owner)) continue;
    for (const [type, kind] of Object.entries(t.descriptor.messages)) if (kind === "command") command(type);
  }
  if (problems.size > 0) throw new Error(`message dispatch is broken: ${[...problems].join("; ")}`);
  return r;
}

/** The SQL driver under the store: the bus and inbound write in its transactions. */
export function driverOf(store: ControllerDeps["store"]): SqlDriver {
  const db = (store as { db?: SqlDriver }).db;
  if (!db) throw new Error("the controller role needs a SQL store (SQLite)");
  return db;
}

/** The controller role's deps, its live settings, and the sync lease's fence checks for synced writes. */
export type OutboundRoleDeps = ControllerRoleDeps & { readonly settings: LiveSettings; readonly fences: SyncFences };

interface Wiring {
  readonly bus: ComponentBus;
  readonly outbound: Outbound;
  readonly aggregator: ComponentConsumer<OutboundContext>;
}

export class OutboundRole {
  private wiring: Promise<Wiring> | undefined;

  constructor(private readonly d: OutboundRoleDeps) {}

  /** Outbound's loop until `signal` aborts: the aggregator's `consume`, the `outbound-flush` and the relay. */
  async run(signal: AbortSignal): Promise<void> {
    const w = await this.wire();
    const onError = (schedule: string, err: unknown) => this.d.log.error("loop step failed", { step: schedule, error: errorText(err) });
    const g = (this.d.ticks ?? new TimeBasedTicks()).create(onError);
    g.schedule("consume", BUS_PERIODS.consume, async () => void (await w.aggregator.consume()));
    g.schedule("outbound-flush", OUTBOUND_FLUSH_MS, async (t) => void (await w.outbound.flush(t)));
    scheduleComponent(g, w.bus);
    await g.run(signal);
  }

  /** Builds the wiring, so the aggregator subscribes before the controller relays its first intents. */
  async ready(): Promise<void> {
    await this.wire();
  }

  /** One drain round, as the loop does over time: the intents batched, sent, and their results relayed. What moved. */
  async drain(t: Tick): Promise<number> {
    const w = await this.wire();
    let moved = await w.aggregator.consume();
    moved += await w.outbound.flush(t);
    moved += await w.bus.relay(t);
    return moved;
  }

  /** The wiring, built once; a failed build (a transient store error) is built again on the next call. */
  private wire(): Promise<Wiring> {
    return (this.wiring ??= forgetOnFailure(this.build(), () => (this.wiring = undefined)));
  }

  private async build(): Promise<Wiring> {
    const d = this.d;
    const db = driverOf(d.store);
    const r = await roleRegistry([OUTBOUND]);
    const topics = r.topics.map((t) => t.descriptor);
    await ensureDiscoveredTopicTables(db.dialect.name, db, CODE_ROOT);
    const bus = (d.bus ?? new SqlBus()).component({ db, component: OUTBOUND, topics, consumerId: d.replica_id ?? SOLO_CONSUMER });
    const sources = d.sources ?? (d.source ? [d.source] : []);
    const byType = new Map(sources.map((s) => [s.type, s]));
    const forge = d.forge ?? null;
    // Only the sync lease's holder writes the synced type (design 05-coordination), whatever the budget.
    const canSend = (type: string) => d.fences.canSend(type);
    // A run's push, a merge queue landing and its base push leave from the factory repo of the host that recorded
    // them (RFC 0015 M7, M8; design 10-event-driven, Git destinations). Solo (one machine) flushes every host's, so
    // an older host id orphans nothing; a replica on a shared store flushes its own host id's, and the `local` host's
    // (rows recorded with no host id: the base pushes carried at upgrade), which any replica pushed before.
    const git = localGit(d.sandbox, forge, () => {
      const c = d.settings.config();
      return { repo: c.repo.path, identity: c.agent_git_identity, timeout_ms: c.run_timeout_ms };
    });
    const own = d.git_host && !d.git_host.flush_all ? [`${GIT_TARGET}:${d.git_host.id}`, `${GIT_TARGET}:${LOCAL_GIT_HOST}`] : [GIT_TARGET];
    const pushes = forge?.pushBranch || git ? own : [];
    // The owner's ledger (issue #570): its captures are flushed by the process that holds the plugin.
    const ledger = d.tacit?.enabled ? [TACIT_TARGET] : [];
    const outbound = new Outbound({
      db,
      bus,
      store: d.store,
      targets: buildTargets({ byType, forge, repo: d.settings.config().repo.path, git, tacit: d.tacit ?? null }),
      ...(d.outbound_auth ? { authorize: d.outbound_auth } : {}),
      scanner: d.scanner,
      log: d.log,
      config: () => {
        const c = d.settings.config();
        return { lease_ms: c.lease_ms, retry_base_ms: c.retry_base_ms, retry_max_ms: c.retry_max_ms, project_key: c.project.key };
      },
      canSend,
      kinds: () => [...[...new Set([...byType.keys(), ...(forge ? [SYNCED] : [])])].filter(canSend), ...pushes, ...ledger],
      fenceFor: (type) => d.fences.fenceFor(type),
      fenceRefused: (fence) => d.fences.fenceRefused(fence),
    });
    const aggregator = new ComponentConsumer<OutboundContext>({
      db, bus, registry: r, component: OUTBOUND, transactional: true,
      context: (tx, emit) => ({
        tx: tx!, emit,
        policy: (destination) => policyFor(d.settings.config().outbound_batching, destination),
        budget: (destination) => {
          const b = destination.startsWith(`${SYNCED}:`) ? d.github_budget?.() : null;
          return b ? { remaining: b.remaining, limit: b.limit } : null;
        },
      }),
    });
    // Before anything relays: a handler new to a topic starts after what the topic holds now (design 10).
    await aggregator.subscribe();
    return { bus, outbound, aggregator };
  }
}
