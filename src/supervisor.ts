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
  type Updater,
} from "./shared/updater.js";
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
  /** Controller + worker in this process, until the signal aborts. Used when the updater runs in place. */
  inPlace(signal: AbortSignal): Promise<void>;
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
      await d.inPlace(stop.signal);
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

/** `factory dev`: supervise per the configured updater; `inPlace` runs controller + worker here. */
export async function runDev(loaded: Loaded, inPlace: (signal: AbortSignal) => Promise<void>): Promise<number> {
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
}

interface Loops {
  /** `outbound`: the role the controller role builds, run on the same signal, so a drain stops it too (a test's stub may have none). */
  controller: { run(signal: AbortSignal): Promise<void>; outbound?: { run(signal: AbortSignal): Promise<void> } };
  worker: { run(signal: AbortSignal, handOver?: AbortSignal): Promise<void> };
}

const quiet: Logger = { info() {}, warn() {}, error() {} };

/**
 * The supervised `dev` child. A drain stops the controller loop (and its stream listeners) and the outbound loop at
 * once, so neither starts a new pass beside the new child's; a pass already running finishes. The worker stops
 * claiming and hands its running implement and review runs over through the pause path (design
 * 05-restart-pauses, 2026-12-05): back in the queue with their WIP and session, for the new child to resume.
 * Other in-flight runs finish (they run on their own lease signal); the new child's controller applies their
 * outcomes on its next pass. Then the drain is acknowledged. `stop` (SIGINT/SIGTERM) is the
 * hard stop of every loop.
 */
export async function runDevChild(app: Loops, channel: DrainChannel, stop: AbortSignal, log: Logger = quiet): Promise<"drained" | "stopped"> {
  const drain = new AbortController();
  channel.onDrain(() => drain.abort());
  const signal = AbortSignal.any([drain.signal, stop]);
  const worker = app.worker.run(signal, drain.signal);
  const controller = app.controller.run(signal).then(() => {
    if (drain.signal.aborted && !stop.aborted) log.info("controller stopped on drain: the new child handles outcomes");
  });
  await Promise.all([worker, controller, app.controller.outbound?.run(signal)]);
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
    });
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
