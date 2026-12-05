import { errorText } from "../core/log.js";
import { LiveSettings, WORKER_KINDS } from "../core/settings.js";
import type { Timestamp, UserId, WorkerId } from "../shared/types.js";
import { loadRunKinds, runKindProblems } from "./run-kind.js";
import { Worker, type WorkerPlugins } from "./runner.js";
import type { WorkerDeps } from "./support.js";
import type { ExecutionEngines } from "./engine/index.js";
import type { TickSource } from "../shared/ticks/tick-generator.js";
import type { FactoryStore } from "../interfaces/factory-store.js";
import type { KeepAwake } from "../shared/keep-awake.js";

export interface WorkerPoolDeps extends Omit<WorkerDeps, "id" | "index" | "active" | "hostRuns"> {
  /**
   * `<host>:<pid>`. Worker n's id is `<id_prefix>:<n>`. The pool has `config.max_workers` slots (absent:
   * `config.workers`); how many of them claim is the live `workers` setting, capped at that.
   */
  id_prefix: string;
  /**
   * The first worker index (SF_WORKER_INDEX_BASE from the supervisor; absent: 0). Workers are numbered
   * base … base + max_workers - 1, so two processes alive at once on one host (an old version draining beside the
   * new one) never hand the same SF_WORKER_INDEX to two runs.
   */
  index_base?: number;
  /** The selected `engine` plugin (`plugins.engine`); absent: the journal over the store's database. */
  engines?: ExecutionEngines;
  /** The selected `ticks` plugin (`plugins.ticks`); absent: `time-based`. Each Worker runs its waits on it. */
  ticks?: TickSource;
  /** The enabled pack checks (design §4, issue #494), loaded and checked at startup; absent: none. Each Worker runs them in its implement runs. */
  pack_checks?: WorkerPlugins["pack_checks"];
  /**
   * The worker's bus (bus.ts), built by compose with outbound's announce: each Worker announces its runs' intents on
   * it, and `run` relays it on its own ticks. Absent: nothing is announced or relayed here.
   */
  bus?: WorkerPlugins["bus"];
  /** Refuses each imported MCP server a run is granted (design 11-plugin-import, owner answer 1); injected from compose. */
  imported_mcp_refusals?: WorkerPlugins["imported_mcp_refusals"];
  /**
   * Lists the requested tools of approved imported MCP servers (design 11-plugin-import, phase 3), injected from
   * compose so no worker file imports the server client. Started each tick unless the last one is still going;
   * absent: never.
   */
  list_mcp_tools?: () => Promise<void>;
}

/** Why the live slot count changed, as the `worker slots` line gives it. "drain" is any stop of the pool. */
export type SlotChangeReason = "start" | "settings change" | "drain";

/** One running slot: its own stop signal (a drop in `workers`) and the loop's promise. */
interface Slot {
  stop: AbortController;
  done: Promise<void>;
}

/**
 * Up to `config.max_workers` Worker loops in one process (architecture §4). They share every dependency, so they
 * share nothing in memory that matters for correctness: each claims through the store, whose claim keeps
 * implement-type runs of overlapping items apart, and each run gets its own worktree. Shared handling:
 * one counted KeepAwake (held while any run is in progress), and one signal, so a drain stops every loop
 * from claiming and `run` resolves only once every in-flight run has finished.
 *
 * Live size (design 2026-11-03): each tick the pool re-reads the settings. Slots below the effective `workers`
 * run, and so does the first slot above them (design 2026-11-18): it claims only while every slot holds an implement
 * or resolve run, and the store gives it only a short run, so a merge check never waits for a build. A slot above those
 * stops claiming, finishes its current run and stops; a stopped slot starts again once `workers` rises. The slot
 * count is the file's `max_workers` (absent: its `workers`), which sizes the supervisor's index block, so no
 * index is ever shared with another process.
 *
 * Reporting (design §5 Coordination, 2026-11-07): one `worker slots` log line when the live count changes (start,
 * a settings change, drain), never on an unchanged tick. Each tick the pool writes its row to the store (pid,
 * host, slots, max_slots, busy, index_base, started_at); while draining it keeps writing with slots 0 until the
 * last run ends, then removes the row. A failed write is logged once per failure streak and never stops a slot.
 */
export class WorkerPool {
  /** Every slot's Worker, running or not. Slot i has index `index_base + i`. */
  readonly workers: readonly Worker[];
  private readonly live: LiveSettings;
  /** Per slot: whether it holds a run now (set between the claim's hold and the run's release). */
  private readonly slotAwake: readonly SlotAwake[];
  private readonly process_id: string;
  private readonly host: string;
  private readonly pid: number;
  private readonly index_base: number;
  private reportFailing = false;
  /** The MCP tool listing in flight, if any: one at a time per process. */
  private listing: Promise<void> | null = null;

  constructor(private readonly d: WorkerPoolDeps) {
    const { id_prefix, index_base = 0, engines, ticks, pack_checks, imported_mcp_refusals, list_mcp_tools: _list, bus, ...shared } = d;
    const awake = new CountedKeepAwake(d.awake);
    this.live = d.settings ?? LiveSettings.fixed(d.config, d.models);
    const settings = this.live;
    const size = d.config.max_workers ?? d.config.workers;
    this.slotAwake = Array.from({ length: size }, () => new SlotAwake(awake));
    const ids = Array.from({ length: size }, (_, i) => `${id_prefix}:${index_base + i}` as WorkerId);
    this.workers = ids.map((id, i) => {
      const index = index_base + i;
      const slotAwake = this.slotAwake[i]!;
      return new Worker({ ...shared, settings, id, index, awake: slotAwake, active: () => this.claims(i), hostRuns: () => this.hostRuns() }, {
        ...(engines ? { engines } : {}), ...(ticks ? { ticks } : {}), ...(pack_checks ? { pack_checks } : {}), ...(imported_mcp_refusals ? { imported_mcp_refusals } : {}),
        ...(bus ? { bus } : {}),
      });
    });
    // id_prefix is `<host>:<pid>`.
    const cut = id_prefix.lastIndexOf(":");
    const pid = Number(id_prefix.slice(cut + 1));
    this.process_id = id_prefix;
    this.host = d.host ?? (cut === -1 ? id_prefix : id_prefix.slice(0, cut));
    this.pid = cut !== -1 && Number.isInteger(pid) ? pid : process.pid;
    this.index_base = index_base;
  }

  /** Slots holding a run now. */
  busy(): number {
    return this.slotAwake.filter((a) => a.busy).length;
  }

  /**
   * Runs running on this host now (design §5 Parallel workers): this pool's busy slots plus the busy slots of the
   * other worker processes on the same host, from their store rows fresh within `lease_ms` (at most one tick old).
   * A failed read counts this pool alone (logged); it never stops a run.
   */
  async hostRuns(): Promise<number> {
    const own = this.busy();
    try {
      const rows = await this.d.store.listWorkerProcesses(this.live.values().lease_ms);
      return own + rows.filter((p) => p.host === this.host && p.process_id !== this.process_id).reduce((n, p) => n + p.busy, 0);
    } catch (err) {
      this.d.log.warn("worker process read failed; test share counts this process only", { error: errorText(err) });
      return own;
    }
  }

  /** Slots that may claim now: the live `workers`, capped at the slot count. */
  size(): number {
    return Math.min(this.live.workers(), this.workers.length);
  }

  /**
   * Loops that run now: the `workers` slots and the first slot above them, when the slot count has one (design §5, 2026-11-18).
   * None at `workers` 0 (design 05-restart-pauses, 2026-11-21): every loop stops claiming and finishes its current run.
   */
  loops(): number {
    const workers = this.live.workers();
    return workers === 0 ? 0 : Math.min(workers + 1, this.workers.length);
  }

  /**
   * Whether slot `i` calls the claim now: below `workers` always; the slot above them only while `workers` of this
   * pool's loops hold a run of any kind (design §5, 2026-11-22), the one case the store's slot cap (ClaimInput.workers)
   * gives it a run, a merge check only. This only spares needless claims; the store's count of running runs decides.
   */
  private claims(i: number): boolean {
    const workers = this.live.workers();
    if (i < workers) return true;
    return i < this.loops() && this.workers.filter((w) => w.holding !== null).length >= workers;
  }

  /**
   * Runs the slots until `signal` aborts, starting and stopping them as `workers` changes; resolves after the
   * last in-flight run is done. `handOver` (a drain): each slot hands its running implement or review run over
   * through the pause path instead of finishing it (design 05-restart-pauses, 2026-12-05).
   */
  async run(signal: AbortSignal, handOver?: AbortSignal): Promise<void> {
    const problems = runKindProblems(WORKER_KINDS, await loadRunKinds());
    if (problems.length > 0) throw new Error(`run kinds are broken: ${problems.join("; ")}`);
    const slots = new Map<number, Slot>();
    const all = new Set<Promise<void>>();
    const started_at = this.d.clock.now().toISOString() as Timestamp;
    // The worker bus's relay on its own ticks, stopped only after the last run ended, so its announces go out too.
    const relayStop = new AbortController();
    const relay = this.d.bus?.run(relayStop.signal, (schedule, err) =>
      this.d.log.error("worker bus tick failed", { schedule, error: errorText(err) }), this.d.ticks, this.d.clock);
    let current: number | null = null;
    while (!signal.aborted) {
      await this.live.refresh();
      const want = this.size();
      if (want !== current) {
        this.logSlots(want, current, current === null ? "start" : "settings change");
        current = want;
      }
      const loops = this.loops();
      this.workers.forEach((w, i) => {
        const slot = slots.get(i);
        if (i < loops && !slot) {
          const stop = new AbortController();
          const onAbort = () => stop.abort();
          signal.addEventListener("abort", onAbort, { once: true });
          const done: Promise<void> = w.run(stop.signal, handOver).finally(() => {
            signal.removeEventListener("abort", onAbort);
            all.delete(done);
            if (slots.get(i)?.done === done) slots.delete(i);
          });
          all.add(done);
          slots.set(i, { stop, done });
        } else if (i >= loops && slot && !slot.stop.signal.aborted) {
          // Stops claiming; the loop finishes its current run, then ends and frees the slot.
          slot.stop.abort();
        }
      });
      this.listMcpTools();
      await this.report(want, started_at);
      await this.d.clock.sleep(this.live.config().tick_ms, signal).catch(() => undefined);
    }
    this.logSlots(0, current, "drain");
    // Draining: keep the row fresh (slots 0, the runs still held) until the last run ends, then remove it.
    while (all.size > 0) {
      await this.report(0, started_at);
      const wake = new AbortController();
      await Promise.race([Promise.all([...all]), this.d.clock.sleep(this.live.config().tick_ms, wake.signal).catch(() => undefined)]);
      wake.abort();
    }
    await this.listing;
    relayStop.abort();
    await relay?.catch((err: unknown) => this.d.log.error("worker bus relay stopped", { error: errorText(err) }));
    await this.d.store.removeWorkerProcess(this.process_id).catch((err: unknown) => this.reportFailed(err));
  }

  /** Starts the injected MCP tool listing unless one is in flight; a failure is logged and never stops a slot. */
  private listMcpTools(): void {
    const list = this.d.list_mcp_tools;
    if (!list || this.listing) return;
    this.listing = list()
      .catch((err: unknown) => this.d.log.warn("MCP tool listing failed", { error: errorText(err) }))
      .finally(() => {
        this.listing = null;
      });
  }

  private logSlots(slots: number, from: number | null, reason: SlotChangeReason): void {
    this.d.log.info("worker slots", { pid: this.pid, slots, from, reason });
  }

  private async report(slots: number, started_at: Timestamp): Promise<void> {
    try {
      await this.d.store.reportWorkerProcess({
        process_id: this.process_id,
        pid: this.pid,
        host: this.host,
        slots,
        max_slots: this.workers.length,
        busy: this.busy(),
        index_base: this.index_base,
        started_at,
      });
      this.reportFailing = false;
    } catch (err) {
      this.reportFailed(err);
    }
  }

  /** The row is a report, not a gate: a failed write never stops a slot. Logged once per failure streak. */
  private reportFailed(err: unknown): void {
    if (this.reportFailing) return;
    this.reportFailing = true;
    this.d.log.warn("worker process report failed", { error: errorText(err) });
  }
}

/** One slot's view of the shared KeepAwake: `busy` while the slot holds a run (hold to release). */
class SlotAwake implements KeepAwake {
  busy = false;

  constructor(private readonly inner: KeepAwake) {}

  hold(): Promise<void> {
    this.busy = true;
    return this.inner.hold();
  }

  release(): Promise<void> {
    this.busy = false;
    return this.inner.release();
  }
}

/** `factory workers …` (design §5 Pause). */
export type WorkersAction = { op: "pause"; count: number } | { op: "pause_all" } | { op: "resume" } | { op: "status" };

export const WORKERS_USAGE = `factory workers pause <n>     pause the n workers whose runs started most recently
factory workers pause --all   pause every worker loop, idle ones included
factory workers resume        clear every pause
factory workers status        list the pauses in force`;

/** Parses `workers` arguments; the usage for anything else (`--by` included: the actor is the CLI identity). */
export function parseWorkersArgs(args: readonly string[]): WorkersAction | { error: string } {
  const [op, arg, extra] = args;
  if (op === "resume" && args.length === 1) return { op: "resume" };
  if ((op === "status" || op === undefined) && args.length <= 1) return { op: "status" };
  if (op === "pause" && extra === undefined) {
    if (arg === "--all") return { op: "pause_all" };
    if (arg !== undefined && /^[1-9]\d{0,3}$/.test(arg)) return { op: "pause", count: Number(arg) };
  }
  return { error: WORKERS_USAGE };
}

export interface WorkersDeps {
  store: Pick<FactoryStore, "pauseWorkers" | "resumeWorkers" | "listWorkerPauses">;
  /** Who pauses or resumes: the CLI identity's user, never a display name. */
  actor: UserId;
  /** The owner check (approve_spec) before a pause or resume writes: the refusal, or null. `status` only reads. */
  refusal: () => Promise<string | null>;
}

/**
 * Applies a `workers` action to the store, the only place pauses live: running workers see it within one
 * tick_ms, on every host. A refused pause or resume writes nothing. Returns the lines to print and the exit code.
 */
export async function runWorkersCommand(d: WorkersDeps, action: WorkersAction): Promise<{ code: number; lines: string[] }> {
  if (action.op !== "status") {
    const refused = await d.refusal();
    if (refused !== null) return { code: 1, lines: [`not changed: ${refused}`] };
  }
  return { code: 0, lines: await applyWorkers(d, action) };
}

async function applyWorkers({ store, actor }: WorkersDeps, action: WorkersAction): Promise<string[]> {
  switch (action.op) {
    case "pause": {
      const { paused } = await store.pauseWorkers({ count: action.count }, actor);
      const lines = paused.length
        ? [`paused ${paused.length} worker${paused.length === 1 ? "" : "s"}: ${paused.join(", ")}`]
        : ["paused no worker: no unpaused worker has a run in progress"];
      if (paused.length > 0 && paused.length < action.count) lines.push(`only ${paused.length} unpaused worker${paused.length === 1 ? " has" : "s have"} a run in progress`);
      if (paused.length) lines.push(PAUSE_NOTE);
      return lines;
    }
    case "pause_all": {
      const { paused } = await store.pauseWorkers({ all: true }, actor);
      return [paused.length ? "paused every worker loop, idle ones included" : "every worker loop was already paused", PAUSE_NOTE];
    }
    case "resume": {
      const { cleared } = await store.resumeWorkers();
      return [cleared ? `cleared ${cleared} pause${cleared === 1 ? "" : "s"}: workers claim again, paused runs resume` : "no pause was in force"];
    }
    case "status": {
      const pauses = await store.listWorkerPauses();
      if (pauses.length === 0) return ["no worker is paused"];
      return pauses.map((p) => `${p.worker_id === "*" ? "every worker" : p.worker_id} paused by ${p.paused_by} since ${p.paused_at}`);
    }
  }
}

const PAUSE_NOTE =
  "implement and review runs go back to the queue within one tick, WIP committed locally and nothing pushed; other runs finish first. Undo with: factory workers resume";

/**
 * Several holders of one KeepAwake: the first hold holds the inner one, the last release releases it. A
 * release with nothing held does nothing. Calls to the inner KeepAwake go out one at a time, in order, so a
 * quick hold-release-hold never reaches it out of order.
 */
export class CountedKeepAwake implements KeepAwake {
  private holders = 0;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly inner: KeepAwake) {}

  hold(): Promise<void> {
    this.holders++;
    return this.holders === 1 ? this.next(() => this.inner.hold()) : this.chain.then(() => undefined, () => undefined);
  }

  release(): Promise<void> {
    if (this.holders === 0) return Promise.resolve();
    this.holders--;
    return this.holders === 0 ? this.next(() => this.inner.release()) : Promise.resolve();
  }

  private next(fn: () => Promise<void>): Promise<void> {
    const result = this.chain.then(fn, fn);
    this.chain = result.catch(() => undefined);
    return result;
  }
}
