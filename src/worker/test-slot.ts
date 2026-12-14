// A run's host test slot (design 04-pre-push-tests, test slots). Only the full test command (argv equal to
// `repo.test_command`) or one narrowed to more than 100 test files (takesTestSlot), in a pre-push check, a merge check
// or a Stop check, runs under it; every other command and a smaller narrowed test command take none. The wait polls the store on the injected
// clock (never a sleep call) and is recorded as the run's waiting row; the worker's heartbeat renews a held slot with a
// take by the same holder. A renewal that finds the slot gone stops the command, and the run waits for a new slot.
// Each ended wait and each ended grant (released, or lost at a renewal) is one row the slot writes, with its round,
// attempt, kind and cap (recordTestSlotUse). Types are structural (the gate entry, the check round, the worker), so
// this component file reads no legacy module but the store's slot functions.

import { availableParallelism } from "node:os";
import { recordTestSlotWait } from "../impl/store/sql/test-slots.js";
import { testSlotCap } from "./settings/test-slots.setting.js";

/** The check round a slot is taken for; structurally the store's TestSlotRound. */
type TestSlotRound = "stop" | "pre_push" | "merge_check" | "interactive";
/** One ended wait or hold; structurally the store's TestSlotUse. */
interface TestSlotUse { what: "hold" | "wait"; run_id: Holder; attempt: number; kind: string; round: TestSlotRound; ms: number; started_at: string; ended_at: string; cap: number }

/** How often a waiting run asks for a slot again, on the worker's clock. */
export const TEST_SLOT_POLL_MS = 5_000;
/**
 * The longest test slot wait the wall-clock timers outside the factory leave room for (the Stop hook's Claude Code
 * timeout, the claude exec backstop): each adds it once per Stop check for a run with a slot. The factory's own
 * limits hold while a run waits, so they still end a run or a check; a wait past this is cut by the outside timers.
 */
export const TEST_SLOT_WAIT_CEILING_MS = 2 * 60 * 60_000;

type SlotStore = Parameters<typeof recordTestSlotWait>[0];
type Holder = Parameters<typeof recordTestSlotWait>[2]["holder"];
/** A gate entry (core/checks.ts `GateEntry`): an argv, or one run in a folder. */
type Entry = readonly string[] | { readonly dir: string; readonly argv: readonly string[] };
/** A check round (core/checks.ts `CheckRound`): the commands that ran, in order, and the failure if any. */
interface Round<R> { results: R[]; failed: R | null }
type Checks<E, R> = (commands: readonly E[], signal: AbortSignal) => Promise<Round<R>>;

interface TestSlotDeps {
  store: SlotStore;
  clock: { sleep(ms: number, signal?: AbortSignal): Promise<void>; now(): Date };
  /** `repo.test_command`: the argv that holds the slot. */
  test_command: readonly string[];
  /** The live cap (`test_slots`, else the host's cores) and the live lease, read at each take. */
  cap(): number;
  lease_ms(): number;
  /** Records the run's waiting row (the store's recordTestSlotWait). */
  recordWait(holder: Holder, lease_ms: number): Promise<void>;
  /** The run's attempt and kind, and the write of one ended wait or hold (the store's recordTestSlotUse); absent: none recorded. */
  use?: { attempt: number; kind: string; record(u: TestSlotUse): Promise<unknown> };
  warn(msg: string, fields: Record<string, string>): void;
  /** Awaited once when a wait begins (the first refused take, before the sleep); workers pass none. */
  on_wait?: () => Promise<void>;
}

/** A wait or a grant in progress: when it started and the cap read at that take. */
interface Span { at: Date; cap: number }

/** A narrowed test command above this many test files takes a slot, like the full one (design 04-pre-push-tests). */
const LARGE_RUN_FILES = 100;

/**
 * Whether `entry` runs under the slot: its argv is `test`, or `test` followed by more than LARGE_RUN_FILES test files
 * (withTestFiles). The files are the arguments after `test` but `--` and `--tests`, so a Gradle `--tests <class>` pair counts once.
 */
export function takesTestSlot(entry: Entry, test: readonly string[]): boolean {
  const argv = "argv" in entry ? entry.argv : entry;
  if (test.length === 0 || argv.length < test.length || !test.every((a, i) => a === argv[i])) return false;
  return argv.length === test.length || argv.slice(test.length).filter((a) => a !== "--" && a !== "--tests").length > LARGE_RUN_FILES;
}

type State = "idle" | "waiting" | "held";

/**
 * Releases in this process: a release wakes this process's waiters, which ask the store again at once instead of at
 * their next poll. Only a hint: the store's take decides, and a waiter in another process still polls.
 */
const local = { releases: 0, wake: new Set<() => void>() };

async function release(store: SlotStore, holder: Holder, at: string): Promise<void> {
  await store.releaseTestSlot(holder, at).catch(() => false);
  local.releases++;
  for (const wake of [...local.wake]) wake();
}

/** One run's slot (the run spec's `TestSlotHold`): idle, waiting for a grant, or held. Scratch for one run; the rows are the store's. */
export class TestSlot {
  private state: State = "idle";
  private lost: AbortController | null = null;
  /** The round of the hold in progress, its wait and its grant: each ends in one recorded row. */
  private round: TestSlotRound = "pre_push";
  private wait: Span | null = null;
  private grant: Span | null = null;
  readonly wait_ceiling_ms = TEST_SLOT_WAIT_CEILING_MS;

  constructor(private readonly d: TestSlotDeps, readonly holder: Holder, private readonly merge_check = false) {}

  waiting(): boolean {
    return this.state === "waiting";
  }

  /** This slot as one check round uses it (the Stop check's `test_slot`): its waits and holds are recorded with `round`. */
  forRound(round: TestSlotRound): { runChecks: TestSlot["runChecks"]; waiting(): boolean; readonly wait_ceiling_ms: number } {
    return { runChecks: (commands, signal, run, unwrap) => this.runChecks(commands, signal, run, unwrap, round), waiting: () => this.waiting(), wait_ceiling_ms: this.wait_ceiling_ms };
  }

  /**
   * `commands` through `run` in order, stopping at the first failure: a command that takes the slot (takesTestSlot)
   * on its own call under the slot, every other command with no slot. `unwrap`: the command as configured, for a caller that wraps each
   * one (the merge check's Node choice); absent: as given. `round`: what the waits and holds are recorded as.
   */
  async runChecks<E extends Entry, R>(commands: readonly E[], signal: AbortSignal, run: Checks<E, R>, unwrap: (entry: E) => Entry = (e) => e, round: TestSlotRound = this.merge_check ? "merge_check" : "pre_push"): Promise<Round<R>> {
    const full = (e: E): boolean => takesTestSlot(unwrap(e), this.d.test_command);
    if (!commands.some(full)) return run(commands, signal);
    const results: R[] = [];
    for (let i = 0; i < commands.length; ) {
      const isFull = full(commands[i]!);
      let j = i + 1;
      while (!isFull && j < commands.length && !full(commands[j]!)) j++;
      const part = commands.slice(i, j);
      const r = isFull ? await this.hold(signal, (sig) => run(part, sig), round) : await run(part, signal);
      results.push(...r.results);
      if (r.failed || signal.aborted || r.results.length < part.length) return { results, failed: r.failed };
      i = j;
    }
    return { results, failed: null };
  }

  /**
   * Waits for a grant, runs `fn` holding the slot, and frees it after, also on a throw; a lost slot runs `fn` again
   * after a new grant. Each wait and each grant ends in one row recorded as `round`.
   */
  async hold<T>(signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>, round: TestSlotRound = this.merge_check ? "merge_check" : "pre_push"): Promise<T> {
    this.round = round;
    try {
      for (;;) {
        await this.acquire(signal);
        const lost = (this.lost = new AbortController());
        let out: { value: T } | null = null;
        try {
          out = { value: await fn(AbortSignal.any([signal, lost.signal])) };
        } catch (err) {
          if (!lost.signal.aborted || signal.aborted) throw err;
        }
        if (out && (!lost.signal.aborted || signal.aborted)) return out.value;
        this.d.warn("test slot gone at renewal; waiting for a new slot", { run_id: this.holder });
      }
    } finally {
      this.lost = null;
      this.state = "idle";
      await release(this.d.store, this.holder, this.d.clock.now().toISOString());
      await this.end("wait");
      await this.end("hold");
    }
  }

  /**
   * Ends the wait or the grant in progress, if any, and records its row: once, since the span is cleared first, and
   * the store's key ignores a repeat. A failed write only warns; it never fails the run.
   */
  private async end(what: TestSlotUse["what"]): Promise<void> {
    const span = what === "wait" ? this.wait : this.grant;
    if (what === "wait") this.wait = null;
    else this.grant = null;
    const use = this.d.use;
    if (!span || !use) return;
    const now = this.d.clock.now();
    await use.record({
      what, run_id: this.holder, attempt: use.attempt, kind: use.kind, round: this.round, ms: Math.max(0, now.getTime() - span.at.getTime()),
      started_at: span.at.toISOString(), ended_at: now.toISOString(), cap: span.cap,
    }).catch((err: unknown) => this.d.warn("test slot use not recorded", { run_id: this.holder, what, error: err instanceof Error ? err.message : String(err) }));
  }

  /**
   * The heartbeat renewal: a take by the same holder, which extends only its own slot. Nothing while no slot is held.
   * A store error keeps the slot (the next heartbeat tries again); a refused take (the slot is gone and the host
   * full) stops the command under it, and the run waits for a new slot. Never fails the run.
   */
  async renew(): Promise<void> {
    if (this.state !== "held") return;
    const ok = await this.take().catch((err: unknown) => {
      this.d.warn("test slot renewal failed; kept until the next heartbeat", { run_id: this.holder, error: err instanceof Error ? err.message : String(err) });
      return true;
    });
    // Freed meanwhile (the state moves while the take awaits): a take that wrote the slot again is undone.
    const now = this.state as State;
    if (now === "idle") await release(this.d.store, this.holder, this.d.clock.now().toISOString());
    else if (!ok && now === "held") {
      this.state = "waiting";
      this.lost?.abort();
      await this.end("hold"); // the grant ends here, lost; the release that follows records nothing more
    }
  }

  private take(cap = this.d.cap()): Promise<boolean> {
    return this.d.store.takeTestSlot({ holder: this.holder, cap, lease_ms: this.d.lease_ms(), merge_check: this.merge_check });
  }

  /** Takes a slot, polling every TEST_SLOT_POLL_MS on the clock while the host is full; a release in this process asks again at once. */
  private async acquire(signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const seen = local.releases;
      const cap = this.d.cap(), at = this.d.clock.now();
      if (await this.take(cap)) {
        this.state = "held";
        this.grant = { at: this.d.clock.now(), cap };
        await this.end("wait");
        return;
      }
      const first = this.wait === null;
      this.state = "waiting";
      this.wait ??= { at, cap };
      await this.d.recordWait(this.holder, this.d.lease_ms());
      if (first) await this.d.on_wait?.();
      if (local.releases !== seen) continue; // a slot was freed meanwhile
      const woke = new AbortController();
      const wake = () => woke.abort();
      local.wake.add(wake);
      try {
        await this.d.clock.sleep(TEST_SLOT_POLL_MS, AbortSignal.any([signal, woke.signal]));
      } catch (err) {
        if (!woke.signal.aborted || signal.aborted) throw err;
      } finally {
        local.wake.delete(wake);
      }
    }
  }
}

/** The worker as its test slots read it: the store, clock, log and cores, the live cap and lease, the test command. */
interface SlotWorker {
  d: { store: SlotStore & { recordTestSlotUse(u: TestSlotUse): Promise<boolean> }; clock: TestSlotDeps["clock"] & { now(): Date }; log: { warn(msg: string, fields: Record<string, string>): void }; cpus?: number };
  cfg: { repo: { test_command: readonly string[] } };
  live: { values(): { test_slots?: number | null; lease_ms: number } };
}

/** The run a slot belongs to: its ID (the holder), kind and attempt, and the input that marks a full run on main. */
interface SlotRun { id: Holder; kind: string; attempt: number; input?: { merge_check?: { full_suite?: unknown } } | null }

/** Whether `run` is the full run on main: a merge-check run no merge waits for, so it has no merge-check priority and no larger CPU share. */
export function isFullSuite(run: Pick<SlotRun, "kind" | "input">): boolean {
  return run.kind === "merge-check" && Boolean(run.input?.merge_check?.full_suite);
}

/** A worker's test slots, one per run it executes, made at the run's first use and dropped at its end. */
export class TestSlots {
  private readonly slots = new Map<Holder, TestSlot>();

  constructor(private readonly w: SlotWorker) {}

  /** The run's slot, made on first use; a merge-check run takes a freed slot before other runs, the full run on main with them. */
  slot(run: SlotRun): TestSlot {
    let s = this.slots.get(run.id);
    if (!s) {
      const { d, live } = this.w;
      const full_suite = isFullSuite(run);
      s = new TestSlot({
        store: d.store, clock: d.clock, test_command: this.w.cfg.repo.test_command,
        cap: () => testSlotCap(live.values().test_slots, d.cpus ?? availableParallelism()),
        lease_ms: () => live.values().lease_ms,
        recordWait: (h, lease_ms) => recordTestSlotWait(d.store, d.clock.now(), { holder: h, lease_ms, full_suite }),
        use: { attempt: run.attempt, kind: run.kind, record: (u) => d.store.recordTestSlotUse(u) },
        warn: (msg, fields) => d.log.warn(msg, fields),
      }, run.id, run.kind === "merge-check" && !full_suite);
      this.slots.set(run.id, s);
    }
    return s;
  }

  /** The heartbeat's renewal of the run's slot, if it has one. */
  async renew(holder: Holder): Promise<void> {
    await this.slots.get(holder)?.renew();
  }

  /** At the run's end. */
  end(holder: Holder): void {
    this.slots.delete(holder);
  }

  /**
   * `commands` through `run`; with `slot` (true, or an `unwrap` for wrapped commands) the full test command under the
   * run's slot, recorded as the merge check's round for a merge-check run and as the pre-push round otherwise.
   */
  run<E extends Entry, R>(owner: SlotRun, commands: readonly E[], signal: AbortSignal, slot: true | ((entry: E) => Entry) | undefined, run: Checks<E, R>): Promise<Round<R>> {
    if (!slot) return run(commands, signal);
    return this.slot(owner).runChecks(commands, signal, run, slot === true ? undefined : slot, owner.kind === "merge-check" ? "merge_check" : "pre_push");
  }
}
