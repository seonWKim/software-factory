// The worker's own component bus (RFC 0015 §5.2; design 10-event-outbound): what the worker announces goes into
// worker_outbox in the transaction that requests it, and the worker loop's own relay moves it to the topic tables,
// so a run's intents reach outbound with the controller stopped. The announce itself is outbound's, passed in by
// compose: a worker imports nothing from outbound (tests/architecture/dependency-direction.test.ts).

import { type BusPlugin, type ComponentBus, type EventBus, SqlBus, scheduleComponent } from "../bus/index.js";
import { ensureDiscoveredTopicTables, loadDescriptors } from "../runtime/index.js";
import type { TopicDescriptor } from "../shared/topic.js";
import { errorText, type Logger } from "../shared/log.js";
import { TimeBasedTicks } from "../shared/ticks/plugins/time-based/time-based-tick-generator.js";
import type { TickGenerator, TickSource, TimeSource } from "../shared/ticks/tick-generator.js";
import { CODE_ROOT, type SqlDriver, forgetOnFailure } from "../state/index.js";

/** The worker's component name: its tables are `worker_outbox` and `worker_inbox`, and its announces' producer. */
export const WORKER = "worker";

/** Outbound's `announce`: the stored intents not yet requested, published on `bus` as DeliveryRequested by `producer`. */
export type Announce = (db: SqlDriver, bus: EventBus, project_id: string, now: string, producer: string) => Promise<number>;

export interface WorkerBusOptions {
  readonly db: SqlDriver;
  /** This process, the owner of what its bus claims. */
  readonly consumerId: string;
  /** `plugins.bus`; absent: `sql`. */
  readonly plugin?: BusPlugin;
}

/** The worker's component bus over `db`, with every discovered topic's tables ensured, as the controller's build does. */
export async function workerBus(o: WorkerBusOptions): Promise<ComponentBus> {
  await ensureDiscoveredTopicTables(o.db.dialect.name, o.db, CODE_ROOT);
  const topics = (await loadDescriptors<TopicDescriptor>(CODE_ROOT, "topic")).map((t) => t.descriptor);
  return (o.plugin ?? new SqlBus()).component({ db: o.db, component: WORKER, topics, consumerId: o.consumerId });
}

/** The worker's bus, built once and shared by every worker loop of a process, with outbound's announce and its relay. */
export class WorkerBus {
  private built: Promise<ComponentBus> | undefined;

  constructor(readonly o: WorkerBusOptions & { readonly announce: Announce }) {}

  /**
   * Every stored intent not yet requested, announced on this bus with producer worker: `announce(db, workerBus,
   * project, now, "worker")`. A failure is logged, never thrown: the intents are stored, and the controller's outbox
   * step, the catch-up, announces them. Returns how many it announced.
   */
  async announceIntents(project: string, now: string, log: Pick<Logger, "warn">): Promise<number> {
    const { db, announce } = this.o;
    try {
      const workerBus = await this.bus();
      return await announce(db, workerBus, project, now, WORKER);
    } catch (err) {
      log.warn("worker announce failed; the controller's outbox step announces the intents", { error: errorText(err) });
      return 0;
    }
  }

  /** The component bus; a failed build (a transient store error) is built again on the next call. */
  bus(): Promise<ComponentBus> {
    return (this.built ??= forgetOnFailure(workerBus(this.o), () => (this.built = undefined)));
  }

  /**
   * The relay and the inbox prune on `g` (scheduleComponent): the worker loop's own ticks. Each tick takes the bus,
   * so a failed build is tried again on the next tick.
   */
  schedule(g: TickGenerator): void {
    scheduleComponent(g, {
      relay: async (t) => (await this.bus()).relay(t),
      prune: async (t) => (await this.bus()).prune(t),
    });
  }

  /** The relay loop until `signal` aborts, on a generator of `ticks` (absent: `time-based`) over `time`. */
  async run(signal: AbortSignal, onError: (schedule: string, err: unknown) => void, ticks: TickSource = new TimeBasedTicks(), time?: TimeSource): Promise<void> {
    const g = ticks.create(onError, time);
    this.schedule(g);
    await g.run(signal);
  }
}
