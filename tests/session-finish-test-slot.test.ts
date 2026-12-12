// Interactive finish takes a host test slot for its full test command, round `interactive` (design 04-pre-push-gates).
import { describe, expect, it } from "vitest";
import { Sessions } from "../src/core/session.js";
import { TEST_SLOT_POLL_MS } from "../src/worker/test-slot.js";
import type { RunId } from "../src/shared/types.js";
import { finishSlot } from "../src/session-cmd.js";
import { started } from "./helpers/harness.js";

const OTHER = "run_other" as RunId;
const LEASE = 600_000;
const ALL = ["2000-01-01T00:00:00.000Z", "2100-01-01T00:00:00.000Z"] as const;

const slotOf = (h: Awaited<ReturnType<typeof started>>) => finishSlot({ store: h.store, clock: h.clock, config: h.cfg, live: { values: () => ({ test_slots: 1, lease_ms: LEASE }) } as never }, h.deps.log);

async function fixture() {
  const h = await started();
  const lines: string[] = [];
  const sessions = new Sessions({ ...h.deps, slot: slotOf(h) });
  const finish = () => sessions.finish({ progress: (l) => lines.push(l) });
  const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r)); };
  const takeOther = () => h.store.takeTestSlot({ holder: OTHER, cap: 1, lease_ms: LEASE, merge_check: false });
  const tests = () => h.sandbox.commands.filter((c) => c === "npm test").length;
  return { h, lines, finish, settle, takeOther, tests };
}

describe("interactive finish and the host test slot", () => {
  it("gives the test command the ordinary CPU share, SF_TEST_WORKERS, next to the tool env", async () => {
    const h = await started();
    const envs: unknown[] = [];
    const exec = h.sandbox.exec.bind(h.sandbox);
    h.sandbox.exec = async (handle, cmd, o) => {
      if (cmd.join(" ") === "npm test") envs.push(o.env);
      return exec(handle, cmd, o);
    };
    // Ten CPUs and no test_slots set: three slots, three test workers each.
    const slot = finishSlot({ store: h.store, clock: h.clock, config: h.cfg, live: { values: () => ({ test_slots: null, lease_ms: LEASE }) } as never }, h.deps.log, 10);
    expect((await new Sessions({ ...h.deps, slot }).finish({})).ok).toBe(true);
    expect(envs).toEqual([{ ...h.deps.toolEnv, SF_TEST_WORKERS: "3" }]);
  });

  it("waits while every slot is taken, prints one wait line, and runs the tests after a release", async () => {
    const f = await fixture();
    expect(await f.takeOther()).toBe(true);
    const done = f.finish();
    await f.settle();
    expect(f.tests()).toBe(0);
    expect(f.lines.filter((l) => l.startsWith("waiting for a test slot"))).toEqual(["waiting for a test slot: 1 of 1 in use"]);
    await f.h.store.releaseTestSlot(OTHER, f.h.clock.now().toISOString());
    f.h.clock.advance(TEST_SLOT_POLL_MS);
    await f.settle();
    const r = await done;
    expect(r.ok).toBe(true);
    expect(f.tests()).toBe(1);
    expect(f.lines.filter((l) => l.startsWith("waiting for a test slot"))).toHaveLength(1);
    expect(await f.h.store.listTestSlotHolds()).toEqual([]);
  });

  it("records the wait and the hold with the interactive round", async () => {
    const f = await fixture();
    await f.takeOther();
    const done = f.finish();
    await f.settle();
    await f.h.store.releaseTestSlot(OTHER, f.h.clock.now().toISOString());
    f.h.clock.advance(TEST_SLOT_POLL_MS);
    await f.settle();
    await done;
    const rows = await f.h.store.listTestSlotUse(...ALL);
    expect(rows.map((r) => [r.what, r.round, r.run_id]).sort()).toEqual([
      ["hold", "interactive", f.h.file.run_id], ["wait", "interactive", f.h.file.run_id],
    ]);
  });

  it("releases the slot when the test command fails", async () => {
    const f = await fixture();
    f.h.sandbox.exits["npm test"] = 1;
    const r = await f.finish();
    expect(r.ok).toBe(false);
    expect(f.tests()).toBe(1);
    expect(await f.h.store.listTestSlotHolds()).toEqual([]);
    expect(f.lines).toEqual([]);
    const rows = await f.h.store.listTestSlotUse(...ALL);
    expect(rows.some((u) => u.what === "hold" && u.round === "interactive")).toBe(true);
  });

  it("an abort during the wait refuses with the stopped line and does not throw", async () => {
    const f = await fixture();
    await f.takeOther();
    const ctl = new AbortController();
    const done = new Sessions({ ...f.h.deps, slot: slotOf(f.h) }).finish({ signal: ctl.signal });
    await f.settle();
    ctl.abort();
    const r = await done;
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toContain("tests: stopped before they finished");
    expect(f.tests()).toBe(0);
  });
});
