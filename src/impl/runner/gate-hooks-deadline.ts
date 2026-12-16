// The gate hooks' time limits (design §4 Pre-push gates): the Stop hook's and the checks' wall-clock limits, and the
// run deadline that holds while a Stop check runs or the run waits for a test slot.

import type { GateHooksOptions } from "./gate-hooks-answer.js";

/** What Claude Code waits for the Stop hook beyond its limit, so the host's own limit always ends it first. */
export const STOP_HOOK_SLACK_MS = 30_000;

/**
 * The wall-clock limits outside the factory's own: `stopHookMs`, what Claude Code gives one Stop hook, and
 * `maxCheckMs`, what the claude exec backstop adds for the Stop checks (each block runs one check, and the stop that
 * is allowed one more). A run with a test slot adds its `wait_ceiling_ms` (TEST_SLOT_WAIT_CEILING_MS) to each, so a slot wait (which the
 * host's own limits do not count) is not cut by them; a run without one gets the same limits as before.
 */
export function hookLimits(spec: Pick<GateHooksOptions["spec"], "stop_check_ms" | "gate_hooks" | "test_slot">): { stopHookMs: number; maxCheckMs: number } {
  const stopHookMs = spec.stop_check_ms + STOP_HOOK_SLACK_MS + (spec.test_slot?.wait_ceiling_ms ?? 0);
  const g = spec.gate_hooks;
  return { stopHookMs, maxCheckMs: (Math.max(0, g.stop_checks - g.stop_blocks_used) + 1) * stopHookMs };
}

export type After = (ms: number, fn: () => void) => () => void;

/** The run deadline counts time in ticks of at most this. */
const DEADLINE_TICK_MS = 1_000;

/**
 * A time limit of `ms`, counted in ticks of `after`; a tick while `held` does not count. The run timeout (design §5
 * Restarts) is held while a Stop check runs (bounded by its own limit), so a slow check never uses up the agent's time;
 * the Stop check's own limit is held while the run waits for a test slot (design 04-pre-push-gates).
 * Out of time: `signal` aborts. Exported for tests.
 */
export function runDeadline(ms: number, held: () => boolean, after: After): { signal: AbortSignal; stop: () => void } {
  const ctl = new AbortController();
  let cancel = (): void => {};
  const tick = (left: number): void => {
    const wait = Math.min(left, DEADLINE_TICK_MS);
    cancel = after(wait, () => {
      const rest = held() ? left : left - wait;
      if (rest > 0) tick(rest);
      else ctl.abort();
    });
  };
  tick(ms);
  return { signal: ctl.signal, stop: () => cancel() };
}
