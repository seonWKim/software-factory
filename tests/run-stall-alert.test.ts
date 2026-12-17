import { describe, expect, it } from "vitest";
import { alarmStep } from "../src/core/alarms.js";
import { ALARM_DEFAULTS } from "../src/core/config.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { stopsAuto } from "../src/core/alarms.js";
import { alarmText } from "../src/ui/alarms.js";
import { cleanScanner, silent } from "./helpers/fakes/config.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { issue, newStore, system } from "./helpers/store.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import type { RunKind, UserId } from "../src/shared/types.js";

// Design 05-alarms: a running run silent for stall_minutes stores one run_stalled alert per stall.

const MIN = 60_000;
const STALL = 20;
let n = 100;

async function running(store: FactoryStore, clock: FakeClock, kind: RunKind = "implement") {
  const k = n++;
  const { item } = await store.createWorkItem(issue(k), system);
  const { run: queued } = await store.enqueueRun({ work_item_id: item.id, kind, idempotency_key: `stall${k}` });
  const run = (await claimRequested(store, clock, queued, "w"))!;
  return { run, item };
}

/** A running interactive session on a new item, started the way `factory session start` does. */
async function session(store: FactoryStore) {
  const { item } = await store.createWorkItem(issue(n++), system);
  const patch = { stage: "RUNNING" as const, allowed_paths: ["src/"] };
  const r = await store.startSession({ id: item.id, expected_version: 1, actor: { kind: "user", id: "github:1" as UserId }, patch, reason: "session_started", detail: {}, owner: "session:h:1", lease_ms: 60_000, transcript_url: null });
  if (!r.ok) throw new Error(r.reason);
  return { run: r.run, item };
}

async function poll(store: FactoryStore, clock: FakeClock, scanner = cleanScanner) {
  return alarmStep(
    { store, scanner, clock, log: silent, project: "p" },
    { ...ALARM_DEFAULTS, probe_interval_ms: 60_000, stall_minutes: STALL },
  );
}

describe("run_stalled alert", () => {
  it("a silent run stores one alert naming item, run and last tool; the next poll stores none", async () => {
    const { store, clock } = await newStore();
    const { run, item } = await running(store, clock);
    await store.recordRunProgress(run.id, run.lease!.token, "Bash");
    clock.advance((STALL - 1) * MIN);
    expect(await poll(store, clock)).toEqual([]);
    clock.advance(2 * MIN);
    const [a, ...rest] = await poll(store, clock);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ pattern: "run_stalled", error_code: "run_stalled", count: STALL + 1 });
    expect(a!.detail).toBe(`run ${run.id} on item ${item.id} has made no progress for ${STALL + 1} minutes; last tool: Bash`);
    expect(alarmText(a!)).toContain(`${STALL + 1} minutes`);
    expect(stopsAuto(a!)).toBe(false);
    clock.advance(5 * MIN);
    expect(await poll(store, clock)).toEqual([]);
    // Not held, not ended.
    expect((await store.getRun(run.id))!.status).toBe("running");
    expect((await store.getWorkItem(item.id))!.blocked_on).toBe("none");
  });

  it("progress after a stall resets the timer, and the next stall has its own key", async () => {
    const { store, clock } = await newStore();
    const { run } = await running(store, clock);
    clock.advance(STALL * MIN);
    const first = await poll(store, clock);
    expect(first).toHaveLength(1);
    await store.recordRunProgress(run.id, run.lease!.token, null);
    clock.advance((STALL - 1) * MIN);
    expect(await poll(store, clock)).toEqual([]);
    clock.advance(2 * MIN);
    const second = await poll(store, clock);
    expect(second).toHaveLength(1);
    expect(second[0]!.pattern_key).not.toBe(first[0]!.pattern_key);
    expect(second[0]!.detail).toContain("last tool: none");
  });

  it("an open tool call (last tool set, no later progress) alerts once and names the tool", async () => {
    const { store, clock } = await newStore();
    const { run } = await running(store, clock);
    clock.advance(MIN);
    await store.recordRunProgress(run.id, run.lease!.token, "WebFetch");
    clock.advance(3 * STALL * MIN);
    const stored = await poll(store, clock);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.detail).toContain("last tool: WebFetch");
    clock.advance(STALL * MIN);
    expect(await poll(store, clock)).toEqual([]);
  });

  it("a session with no progress alerts once after stall_minutes, named by its start; a repeat poll stores none", async () => {
    const { store, clock } = await newStore();
    const { run, item } = await session(store);
    clock.advance(STALL * MIN);
    const [a, ...rest] = await poll(store, clock);
    expect(rest).toEqual([]);
    expect(a).toMatchObject({ pattern: "run_stalled", error_code: "run_stalled" });
    expect(a!.pattern_key).toBe(`run_stalled:${run.id}:${(await store.listRunningProgress()).find((r) => r.run_id === run.id)!.started_at}`);
    expect(a!.detail).toBe(`run ${run.id} on item ${item.id} has made no progress for ${STALL} minutes; last tool: none`);
    expect(await poll(store, clock)).toEqual([]);
  });

  it("a session whose progress is newer than stall_minutes stores nothing", async () => {
    const { store, clock } = await newStore();
    const { run } = await session(store);
    clock.advance(STALL * MIN);
    await store.recordRunProgress(run.id, run.lease!.token, "Bash");
    clock.advance((STALL - 1) * MIN);
    expect(await poll(store, clock)).toEqual([]);
  });

  it("after the alert the session run is still running and its item is not blocked", async () => {
    const { store, clock } = await newStore();
    const { run, item } = await session(store);
    clock.advance(3 * STALL * MIN);
    expect(await poll(store, clock)).toHaveLength(1);
    expect((await store.getRun(run.id))!.status).toBe("running");
    expect((await store.getWorkItem(item.id))!.blocked_on).toBe("none");
  });

  it("a detail the scanner flags is stored as null", async () => {
    const { store, clock } = await newStore();
    await running(store, clock);
    clock.advance(STALL * MIN);
    const flagged = { scan: async () => ({ clean: false, findings: [] }) } as unknown as typeof cleanScanner;
    const [a] = await poll(store, clock, flagged);
    expect(a!.detail).toBeNull();
  });

  it("a run in its checks (last tool StructuredOutput) is not stalled while marks keep coming; a silent check alerts once", async () => {
    const { store, clock } = await newStore();
    const { run } = await running(store, clock);
    await store.recordRunProgress(run.id, run.lease!.token, "StructuredOutput");
    for (let i = 0; i < 4; i++) {
      clock.advance((STALL - 5) * MIN);
      await store.recordRunProgress(run.id, run.lease!.token, null); // a check mark names no tool
      expect(await poll(store, clock)).toEqual([]);
    }
    clock.advance((STALL + 1) * MIN);
    const [a, ...rest] = await poll(store, clock);
    expect(rest).toEqual([]);
    expect(a!.detail).toContain("last tool: StructuredOutput");
    clock.advance(MIN);
    expect(await poll(store, clock)).toEqual([]);
  });
});
