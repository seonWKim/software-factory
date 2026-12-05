// The `dev` entry point. Resolves the Updater through the plugin registry. Under `none` it runs controller +
// worker in this process, between the updater's start and shutdown (which write the status file). Under
// `git-worktree` it runs them in children forked from built version folders: on a new base commit it starts
// the new child first, then asks the old one to drain (an IPC message); stop (SIGTERM) goes to every live child.
// There it also runs `factory ui` as a child, swapped to the new folder on each new revision.

import { type ChildProcess, fork } from "node:child_process";
import { type Loaded } from "./load-config.js";
import { Plugins } from "./plugin-set.js";
import { errorText, type Logger } from "./core/log.js";
import type { Clock } from "./interfaces/clock.js";
import {
  type ChildHandle,
  type ChildLauncher,
  type ChildSpec,
  type CommandRunner,
  DRAINED_MESSAGE,
  DRAIN_MESSAGE,
  CHILD_ERROR_MESSAGE,
  ROLE_MESSAGE,
  type RoleStates,
  type Updater,
} from "./shared/updater.js";
import { tickAt, type Tick } from "./shared/ticks/tick-generator.js";
import { SystemClock } from "./impl/clock/system-clock.js";
import { ConsoleLogger } from "./impl/log/console-logger.js";
import { runProcess } from "./impl/process/run-process.js";
import { GitWorktreeUpdater } from "./impl/updater/git-worktree.js";
import { createPlugin } from "./plugins.js";
import { modelCredentialCheck } from "./compose.js";

export { SUPERVISED_ENV } from "./shared/updater.js";

export interface SignalSource {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface SuperviseDeps {
  updater: Updater;
  clock: Clock;
  pollMs: number;
  log: Logger;
  signals: SignalSource;
  /** Controller, worker and outbound in this process, until the signal aborts; `roles` hears outbound's state. Used when the updater runs in place. */
  inPlace(signal: AbortSignal, roles: (roles: RoleStates) => void): Promise<void>;
}

/** Runs until SIGINT/SIGTERM. Then stops every live child (old and new) and returns once all have exited. */
export async function supervise(d: SuperviseDeps): Promise<number> {
  const stop = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) d.signals.once(sig, () => stop.abort());
  const step = (name: string, fn: () => Promise<void>) =>
    fn().catch((err: unknown) => d.log.error(`updater ${name} failed`, { error: errorText(err) }));
  if (d.updater.mode === "in-place") {
    await d.updater.start();
    // Polls beside the in-place run (the none updater retries a failed status write there), until the run ends.
    const ran = new AbortController();
    const polls = (async () => {
      while (!ran.signal.aborted) {
        await d.clock.sleep(d.pollMs, ran.signal).catch(() => undefined);
        if (ran.signal.aborted) break;
        await step("poll", () => d.updater.poll());
      }
    })();
    try {
      await d.inPlace(stop.signal, (roles) => void d.updater.roles?.(roles));
    } finally {
      ran.abort();
      await polls;
      await d.updater.shutdown();
    }
    return 0;
  }
  const stopping: { done?: Promise<void> } = {};
  stop.signal.addEventListener(
    "abort",
    () => {
      d.log.info("stop requested: stopping every live child", { pids: (d.updater.childPids?.() ?? [d.updater.childPid()].filter((p) => p !== null)).join(",") });
      stopping.done = d.updater.shutdown();
    },
    { once: true },
  );

  await step("start", () => d.updater.start());
  while (!stop.signal.aborted) {
    await d.clock.sleep(d.pollMs, stop.signal).catch(() => undefined);
    if (stop.signal.aborted) break;
    await step("poll", () => d.updater.poll());
  }
  await (stopping.done ?? d.updater.shutdown());
  const left = d.updater.childPids?.() ?? [];
  if (left.length) d.log.error("children still live after shutdown", { pids: left.join(",") });
  d.log.info("supervisor stopped");
  return 0;
}

export function createUpdater(
  loaded: Loaded,
  deps: { run: CommandRunner; launcher: ChildLauncher; clock: Clock; log: Logger },
): Promise<Updater> {
  return createPlugin(loaded.registry, "updater", loaded.plugins.updater, { ...new Plugins(loaded).base, ...deps });
}

/** `factory dev`: supervise per the configured updater; `inPlace` runs controller, worker and outbound here. */
export async function runDev(loaded: Loaded, inPlace: SuperviseDeps["inPlace"]): Promise<number> {
  const clock = await new Plugins(loaded).clock();
  const log = new ConsoleLogger(clock, "supervisor");
  await warnMissingCredential(modelCredentialCheck(loaded, await new Plugins(loaded).secrets()), log);
  const updater = await createUpdater(loaded, { run: runProcess, launcher: new ForkLauncher(), clock, log });
  // Built versions also serve the status page, so it restarts on each new revision (design: Self-update).
  if (updater instanceof GitWorktreeUpdater) updater.serveUi();
  return supervise({ updater, clock, pollMs: loaded.config.poll_interval_ms, log, signals: process, inPlace });
}

/**
 * `factory dev`'s one warning line at start when the model credential is missing (design §5 Restarts, setup state):
 * doctor's line. The workers claim no agent run until it is added; nothing else stops.
 */
export async function warnMissingCredential(check: (() => Promise<string | null>) | null, log: Logger): Promise<void> {
  const missing = check ? await check() : null;
  if (missing) log.warn(missing);
}

// --- child side -----------------------------------------------------------------------------------------

export interface DrainChannel {
  /** Calls `cb` once a drain was requested (at once if it already was). */
  onDrain(cb: () => void): void;
  /** Tells the supervisor the worker drained. */
  acknowledge(): Promise<void>;
  /** Tells the supervisor the outbound loop's state (ROLE_MESSAGE). Absent: no supervisor listens. */
  roles?(roles: RoleStates): void;
}

/** The outbound role as the loops run it: its loop, and one drain round (what moved) for the flush on a drain. */
export interface OutboundLoop {
  run(signal: AbortSignal): Promise<void>;
  drain(t: Tick): Promise<number>;
}

export interface Loops {
  /** `outbound`: the role the controller role builds, run as its own loop (a test's stub may have none). */
  controller: { run(signal: AbortSignal): Promise<void>; outbound?: OutboundLoop };
  worker: { run(signal: AbortSignal, handOver?: AbortSignal): Promise<void> };
  /** The time the outbound backoff reads and waits on; absent: the system clock. */
  clock?: Clock;
}

/** Outbound's restart backoff (design 05-restarts): base and cap, code constants; it doubles per crash in a row. */
export const OUTBOUND_BACKOFF_MS = 1_000;
export const OUTBOUND_BACKOFF_MAX_MS = 60_000;
/** The wait before the restart after the `crashes`-th crash in a row: base × 2^(crashes−1), capped. */
export const outboundBackoff = (crashes: number): number => Math.min(OUTBOUND_BACKOFF_MS * 2 ** (crashes - 1), OUTBOUND_BACKOFF_MAX_MS);
/** Drain rounds the flush on a drain runs at most before it leaves the rest to the new child. */
const FLUSH_ROUNDS = 50;

const quiet: Logger = { info() {}, warn() {}, error() {} };

export interface RoleOptions {
  /** A drain request: stops the controller at once, the worker hands over, outbound flushes after both. Absent: none. */
  drain?: AbortSignal;
  log?: Logger;
  /** Hears outbound's state on each start and crash. */
  report?: (roles: RoleStates) => void;
}

/**
 * The controller, worker and outbound loops of one process, each on its own signal (design 05-restarts). `stop` and a
 * drain stop the controller at once; the worker stops claiming and hands its pausable runs over (`drain` is its
 * hand-over signal). Outbound runs until both have stopped (or `stop`), so the decisions of a last pass go out, then on a
 * drain flushes what is announced and due. A crashed outbound loop is logged and started again after `outboundBackoff`;
 * the controller and the worker keep running, and the intents decided meanwhile wait in the store.
 */
export async function runRoles(app: Loops, stop: AbortSignal, o: RoleOptions = {}): Promise<void> {
  const log = o.log ?? quiet;
  const clock = app.clock ?? new SystemClock();
  const drain = o.drain ?? new AbortController().signal;
  const signal = AbortSignal.any([drain, stop]);
  const worker = app.worker.run(signal, drain);
  const controller = app.controller.run(signal).then(() => {
    if (drain.aborted && !stop.aborted) log.info("controller stopped on drain: the new child handles outcomes");
  });
  const decided = new AbortController();
  const both = Promise.all([worker, controller]).finally(() => decided.abort());
  const outbound = app.controller.outbound;
  await Promise.all([both, outbound && superviseOutbound(outbound, AbortSignal.any([stop, decided.signal]), clock, log, o.report)]);
  if (outbound && drain.aborted && !stop.aborted) await flushOutbound(outbound, clock, log);
}

/** Runs outbound until `signal` aborts; a crash (a throw, or a return before the stop) restarts it after the backoff. */
async function superviseOutbound(outbound: OutboundLoop, signal: AbortSignal, clock: Clock, log: Logger, report?: (roles: RoleStates) => void): Promise<void> {
  let crashes = 0;
  while (!signal.aborted) {
    report?.({ outbound: "running" });
    const started = clock.now().getTime();
    const err = await outbound.run(signal).then(() => new Error("the outbound loop returned before its stop"), (e: unknown) => e);
    if (signal.aborted) return;
    // A loop that ran as long as the cap before it crashed starts the count again.
    crashes = clock.now().getTime() - started >= OUTBOUND_BACKOFF_MAX_MS ? 1 : crashes + 1;
    const backoff = outboundBackoff(crashes);
    log.error("outbound loop crashed; restarting after backoff", { crashes, backoff_ms: backoff, error: errorText(err) });
    report?.({ outbound: "restarting" });
    await clock.sleep(backoff, signal).catch(() => undefined);
  }
}

/** On a drain: outbound's drain rounds until nothing moves, so what is announced and due goes out before the ack. */
async function flushOutbound(outbound: OutboundLoop, clock: Clock, log: Logger): Promise<void> {
  try {
    for (let round = 0; round < FLUSH_ROUNDS; round++) {
      if ((await outbound.drain(tickAt("outbound-flush", 1, clock.now().getTime()))) === 0) return;
    }
  } catch (err) {
    log.error("outbound flush on drain failed; the new child sends the rest", { error: errorText(err) });
  }
}

/**
 * The supervised `dev` child: its three loops (runRoles), a drain request from the supervisor, outbound's state sent
 * back over IPC. The worker's running implement and review runs go back to the queue with their WIP and session
 * (design 05-restart-pauses, 2026-12-05) for the new child to resume; other in-flight runs finish on their own lease
 * signal, and the new child's controller applies their outcomes. Then the drain is acknowledged. `stop`
 * (SIGINT/SIGTERM) is the hard stop of every loop.
 */
export async function runDevChild(app: Loops, channel: DrainChannel, stop: AbortSignal, log: Logger = quiet): Promise<"drained" | "stopped"> {
  const drain = new AbortController();
  channel.onDrain(() => drain.abort());
  await runRoles(app, stop, { drain: drain.signal, log, ...(channel.roles ? { report: (r: RoleStates) => channel.roles!(r) } : {}) });
  if (stop.aborted || !drain.signal.aborted) return "stopped";
  await channel.acknowledge();
  return "drained";
}

const isMessage = (m: unknown, type: string) => typeof m === "object" && m !== null && (m as { type?: unknown }).type === type;

/** The child's end of the IPC channel. Listens from creation, so a drain sent during startup is not lost. */
export function processChannel(proc: NodeJS.Process = process): DrainChannel {
  let requested = false;
  let listener: (() => void) | null = null;
  proc.on("message", (m: unknown) => {
    if (!isMessage(m, DRAIN_MESSAGE) || requested) return;
    requested = true;
    listener?.();
  });
  return {
    onDrain(cb) {
      listener = cb;
      if (requested) cb();
    },
    acknowledge: () =>
      new Promise((resolve) => {
        if (!proc.send || !proc.connected) return resolve();
        proc.send({ type: DRAINED_MESSAGE }, undefined, {}, () => resolve());
      }),
    roles(roles) {
      if (proc.send && proc.connected) proc.send({ type: ROLE_MESSAGE, roles });
    },
  };
}

// --- supervisor side ------------------------------------------------------------------------------------

/** Forks `dist/main.js` of a version folder with an IPC channel. Output goes to the supervisor's terminal. */
export class ForkLauncher implements ChildLauncher {
  launch(spec: ChildSpec): ChildHandle {
    const child = fork(spec.entry, [...spec.args], {
      cwd: spec.cwd,
      env: { ...process.env, ...spec.env },
      execArgv: ["--disable-warning=ExperimentalWarning"],
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    return new ForkedChild(child);
  }
}

class ForkedChild implements ChildHandle {
  drainAcknowledged = false;
  lastError: string | null = null;
  lastErrorCode: string | null = null;
  private rolesListener: ((roles: RoleStates) => void) | null = null;
  readonly exited: Promise<number | null>;

  constructor(private readonly c: ChildProcess) {
    this.exited = new Promise((resolve) => {
      c.once("exit", (code) => resolve(code));
      c.once("error", () => {
        if (c.exitCode !== null || c.pid === undefined) resolve(c.exitCode);
      });
    });
    c.on("message", (m: unknown) => {
      if (isMessage(m, DRAINED_MESSAGE)) this.drainAcknowledged = true;
      if (isMessage(m, CHILD_ERROR_MESSAGE)) {
        const e = m as { error?: unknown; code?: unknown };
        this.lastError = String(e.error ?? "").slice(0, 500);
        this.lastErrorCode = typeof e.code === "string" ? e.code.slice(0, 100) : null;
      }
      if (isMessage(m, ROLE_MESSAGE)) {
        const state = (m as { roles?: { outbound?: unknown } }).roles?.outbound;
        if (state === "running" || state === "restarting") this.rolesListener?.({ outbound: state });
      }
    });
  }

  onRoles(cb: (roles: RoleStates) => void): void {
    this.rolesListener = cb;
  }

  get pid(): number {
    return this.c.pid ?? -1;
  }

  requestDrain(): void {
    if (this.c.connected) this.c.send({ type: DRAIN_MESSAGE });
  }

  kill(signal: "SIGTERM" | "SIGKILL"): void {
    this.c.kill(signal);
  }
}
