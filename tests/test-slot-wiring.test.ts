import { mkdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckRound } from "../src/shared/checks.js";
import type { Run, RunId } from "../src/shared/types.js";
import { GATE_HOOKS_DIR } from "../src/impl/runner/gate-hooks.js";
import { gateAnswerer } from "../src/impl/runner/gate-hooks-answer.js";
import { STOP_HOOK_SLACK_MS, hookLimits, runDeadline } from "../src/impl/runner/gate-hooks-deadline.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { readTestSlots, recordTestSlotWait } from "../src/impl/store/sql/test-slots.js";
import type { AgentRunSpec, GateHooks } from "../src/shared/agent-runner.js";
import type { ExecOptions, ExecResult, SandboxHandle } from "../src/shared/sandbox.js";
import { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { SqliteDriver } from "../src/impl/store/sqlite/sqlite-driver.js";
import { finishSlot } from "../src/session-cmd.js";
import { testSlotCap } from "../src/worker/settings/test-slots.setting.js";
import { TEST_SLOT_POLL_MS, TEST_SLOT_WAIT_CEILING_MS, TestSlot, TestSlots, takesTestSlot } from "../src/worker/test-slot.js";
import { config } from "./helpers/fakes/config.js";
import { FakeSandbox } from "./helpers/fakes/runner.js";
import { pipeline } from "./helpers/harness.js";
import { issue, newStore, system } from "./helpers/store.js";
import { tempDir } from "./helpers/temp-dir.js";
import { requestThenTick } from "./helpers/request-then-tick.js";

// Host test slots in the test runs (design 04-pre-push-tests): a full test command (argv equal to repo.test_command)
// or one narrowed to more than 100 test files, in a pre-push check, a merge check or a Stop check, runs under the
// run's slot, taken before it starts and freed when it ends; every other command takes none. Its time limit starts
// at the grant, a waiting run holds its run timeout and its Stop check limit, and its waiting row is in the store.

const TEST = ["npm", "test"];
const TYPECHECK = ["npm", "run", "typecheck"];
const NOW = "2026-12-07T10:00:00.000Z";
const LEASE = 60_000;
const id = (n: string) => `run_${n}` as RunId;
const ok = (): ExecResult => ({ exit_code: 0, signal: null, stdout: "", stderr: "", timed_out: false });

/** Lets every pending promise settle; a FakeClock wait never resolves by itself. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

async function slotFixture(cap = 1) {
  const { store, clock } = await newStore();
  const db = storeSql(store);
  const warned: string[] = [];
  const takes: RunId[] = [];
  const counted = { takeTestSlot: async (s: Parameters<typeof store.takeTestSlot>[0]) => (takes.push(s.holder), store.takeTestSlot(s)), releaseTestSlot: (h: RunId, at: string) => store.releaseTestSlot(h, at) };
  const slot = (holder: RunId) => new TestSlot({
    store: counted, clock, test_command: TEST, cap: () => cap, lease_ms: () => LEASE,
    recordWait: (h, lease_ms) => recordTestSlotWait(store, clock.now(), { holder: h, lease_ms }),
    warn: (m) => warned.push(m),
  }, holder);
  const slots = () => readTestSlots(db, clock.now().toISOString());
  return { store, clock, db, slot, slots, takes, warned };
}

/** A check runner that records, for each command, the slots held when it started; `exit` picks a command's result. */
function recorder(slots: () => Promise<{ held: RunId[] }>, exit: (argv: readonly string[]) => Promise<ExecResult> = async () => ok()) {
  const ran: { argv: string[]; held: RunId[] }[] = [];
  const run = async (commands: readonly (readonly string[] | { argv: readonly string[] })[], signal: AbortSignal): Promise<CheckRound> => {
    const results: CheckRound["results"] = [];
    for (const c of commands) {
      const argv = [...("argv" in c ? c.argv : c)];
      ran.push({ argv, held: (await slots()).held });
      const r = await exit(argv);
      if (signal.aborted) return { results, failed: null };
      const res = { command: argv, ok: r.exit_code === 0, how: r.exit_code === 0 ? "passed" : `exited ${r.exit_code}`, tail: "" };
      results.push(res);
      if (!res.ok) return { results, failed: res };
    }
    return { results, failed: null };
  };
  return { ran, run };
}

/** `n` test file names. */
const files = (n: number) => Array.from({ length: n }, (_, i) => `tests/f${i}.test.ts`);

describe("which commands hold the slot", () => {
  it("the full test command, and a narrowed one above 100 test files", () => {
    expect(takesTestSlot(TEST, TEST)).toBe(true);
    expect(takesTestSlot({ dir: "web", argv: TEST }, TEST)).toBe(true);
    expect(takesTestSlot([...TEST, "--", "tests/a.test.ts"], TEST)).toBe(false);
    expect(takesTestSlot(TYPECHECK, TEST)).toBe(false);
    expect(takesTestSlot(["npm"], TEST)).toBe(false);
    expect(takesTestSlot([...TEST, "--", ...files(100)], TEST)).toBe(false);
    expect(takesTestSlot([...TEST, "--", ...files(101)], TEST)).toBe(true);
    expect(takesTestSlot({ dir: "web", argv: [...TEST, "--", ...files(101)] }, TEST)).toBe(true);
    expect(takesTestSlot([...TYPECHECK, ...files(101)], TEST)).toBe(false);
  });

  it("counts a Gradle `--tests <class>` pair once", () => {
    const gradle = ["./gradlew", "test"];
    const pairs = (n: number) => Array.from({ length: n }, (_, i) => ["--tests", `*.T${i}`]).flat();
    expect(takesTestSlot([...gradle, ...pairs(100)], gradle)).toBe(false);
    expect(takesTestSlot([...gradle, ...pairs(101)], gradle)).toBe(true);
  });

  it("a narrowed run of 100 test files takes no slot; one of 101 takes one before it starts and frees it when it ends", async () => {
    const f = await slotFixture();
    const r = recorder(f.slots);
    const small = [...TEST, "--", ...files(100)], large = [...TEST, "--", ...files(101)];
    const round = await f.slot(id("a")).runChecks([small, large, TYPECHECK], new AbortController().signal, r.run);
    expect(round.failed).toBeNull();
    expect(r.ran.map((x) => x.held)).toEqual([[], [id("a")], []]);
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });

  it("a large narrowed run waits while a merge check waits, with a slot free", async () => {
    const f = await slotFixture(2);
    const { item } = await f.store.createWorkItem(issue(1), system);
    const { run: mc } = await f.store.enqueueRun({ work_item_id: item.id, kind: "merge-check", idempotency_key: "mc" });
    expect(await f.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    expect(await f.store.takeTestSlot({ holder: mc.id, cap: 1, lease_ms: LEASE, merge_check: true })).toBe(false);
    const r = recorder(f.slots);
    const slot = f.slot(id("a"));
    const done = slot.runChecks([[...TEST, "--", ...files(101)]], new AbortController().signal, r.run);
    await settle();
    expect(slot.waiting()).toBe(true);
    expect(r.ran).toEqual([]);
    expect(await f.store.takeTestSlot({ holder: mc.id, cap: 2, lease_ms: LEASE, merge_check: true })).toBe(true);
    await f.store.releaseTestSlot(mc.id, NOW);
    f.clock.advance(TEST_SLOT_POLL_MS);
    expect((await done).failed).toBeNull();
    expect(r.ran.map((x) => [...x.held].sort())).toEqual([[id("a"), id("other")].sort()]);
  });

  it("a narrowed test command and every other check command take no slot", async () => {
    const f = await slotFixture();
    const r = recorder(f.slots);
    const round = await f.slot(id("a")).runChecks([TYPECHECK, [...TEST, "--", "tests/a.test.ts"], ["npm", "run", "lint"]], new AbortController().signal, r.run);
    expect(round.failed).toBeNull();
    expect(r.ran.map((x) => x.held)).toEqual([[], [], []]);
    expect(f.takes).toEqual([]);
  });
});

describe("the slot around a full test run", () => {
  it("is taken before the full test command starts and freed when it ends; the commands around it hold none", async () => {
    const f = await slotFixture();
    const r = recorder(f.slots);
    const round = await f.slot(id("a")).runChecks([TYPECHECK, TEST, ["npm", "run", "lint"]], new AbortController().signal, r.run);
    expect(round.failed).toBeNull();
    expect(round.results.map((x) => x.command)).toEqual([TYPECHECK, TEST, ["npm", "run", "lint"]]);
    expect(r.ran).toEqual([{ argv: TYPECHECK, held: [] }, { argv: TEST, held: [id("a")] }, { argv: ["npm", "run", "lint"], held: [] }]);
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });

  it("is freed when the test command fails, and the list stops there", async () => {
    const f = await slotFixture();
    const r = recorder(f.slots, async (argv) => (argv.join(" ") === "npm test" ? { ...ok(), exit_code: 1 } : ok()));
    const round = await f.slot(id("a")).runChecks([TEST, TYPECHECK], new AbortController().signal, r.run);
    expect(round.failed?.command).toEqual(TEST);
    expect(r.ran.map((x) => x.argv)).toEqual([TEST]);
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });

  it("is freed when the test command throws or is aborted (its time limit ran out)", async () => {
    const f = await slotFixture();
    const thrown = recorder(f.slots, async () => { throw new Error("timed out"); });
    await expect(f.slot(id("a")).runChecks([TEST], new AbortController().signal, thrown.run)).rejects.toThrow("timed out");
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
    const ctl = new AbortController();
    const aborted = recorder(f.slots, async () => (ctl.abort(), ok()));
    await f.slot(id("b")).runChecks([TEST], ctl.signal, aborted.run);
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });
});

describe("a run that waits for a slot", () => {
  it("waits on the clock with its waiting row in the store, and its command starts only at the grant", async () => {
    const f = await slotFixture(1);
    expect(await f.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    const r = recorder(f.slots);
    const slot = f.slot(id("a"));
    const done = slot.runChecks([TEST], new AbortController().signal, r.run);
    await settle();
    expect(slot.waiting()).toBe(true);
    expect(r.ran).toEqual([]);
    // The display reads who waits from the store.
    expect(await f.slots()).toEqual({ held: [id("other")], waiting: [id("a")] });
    f.clock.advance(TEST_SLOT_POLL_MS);
    await settle();
    expect(r.ran).toEqual([]);
    await f.store.releaseTestSlot(id("other"), NOW);
    f.clock.advance(TEST_SLOT_POLL_MS);
    expect((await done).failed).toBeNull();
    expect(slot.waiting()).toBe(false);
    expect(r.ran).toEqual([{ argv: TEST, held: [id("a")] }]);
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });

  it("a slot freed by another run in this process wakes the waiter at once, with no poll", async () => {
    const f = await slotFixture(1);
    let finish: (() => void) | null = null;
    const first = f.slot(id("a")).runChecks([TEST], new AbortController().signal, recorder(f.slots, () => new Promise((r) => (finish = () => r(ok())))).run);
    await settle();
    const r = recorder(f.slots);
    const second = f.slot(id("b"));
    const done = second.runChecks([TEST], new AbortController().signal, r.run);
    await settle();
    expect(second.waiting()).toBe(true);
    finish!();
    await first;
    expect((await done).failed).toBeNull();
    expect(r.ran).toEqual([{ argv: TEST, held: [id("b")] }]);
  });

  it("an abort while waiting ends the wait and leaves no row", async () => {
    const f = await slotFixture(1);
    await f.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
    const ctl = new AbortController();
    const r = recorder(f.slots);
    const done = f.slot(id("a")).runChecks([TEST], ctl.signal, r.run);
    await settle();
    ctl.abort(new Error("lease lost"));
    await expect(done).rejects.toThrow("lease lost");
    expect(r.ran).toEqual([]);
    expect(await f.slots()).toEqual({ held: [id("other")], waiting: [] });
  });
});

describe("renewal with the heartbeat", () => {
  it("a renewal while held is a take by the same holder; with no slot held it takes nothing", async () => {
    const f = await slotFixture(2);
    const slot = f.slot(id("a"));
    await slot.renew();
    expect(f.takes).toEqual([]);
    let renewed = false;
    await slot.runChecks([TEST], new AbortController().signal, recorder(f.slots, async () => {
      await slot.renew();
      renewed = true;
      return ok();
    }).run);
    expect(renewed).toBe(true);
    expect(f.takes).toEqual([id("a"), id("a")]);
  });

  it("a renewal that finds the slot gone makes the run wait for a new slot, then run again, and not fail", async () => {
    const f = await slotFixture(1);
    const slot = f.slot(id("a"));
    let calls = 0;
    const r = recorder(f.slots, async () => {
      calls++;
      if (calls > 1) return ok();
      // The slot's lease ran out and another run took it; the next heartbeat's renewal finds it gone.
      await f.db.run("DELETE FROM worker_test_slots WHERE holder = ?", [id("a")]);
      await f.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
      await slot.renew();
      expect(slot.waiting()).toBe(true);
      return { ...ok(), exit_code: 137 };
    });
    const done = slot.runChecks([TEST], new AbortController().signal, r.run);
    await settle();
    expect(calls).toBe(1);
    expect(await f.slots()).toEqual({ held: [id("other")], waiting: [id("a")] });
    await f.store.releaseTestSlot(id("other"), NOW);
    f.clock.advance(TEST_SLOT_POLL_MS);
    const round = await done;
    expect(round.failed).toBeNull();
    expect(calls).toBe(2);
    expect(f.warned).toContain("test slot gone at renewal; waiting for a new slot");
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });
});

/** Manual timers for the gate hooks' `after`: `advance` fires every timer due, in order. */
function timers() {
  let now = 0;
  let list: { at: number; fn: () => void }[] = [];
  return {
    after: (ms: number, fn: () => void) => {
      const t = { at: now + ms, fn };
      list.push(t);
      return () => void (list = list.filter((x) => x !== t));
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = list.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        list = list.filter((t) => t !== next);
        now = next.at;
        next.fn();
      }
      now = end;
    },
  };
}

describe("the Stop check", () => {
  const LIMIT = 10_000;

  async function stopFixture(exit: (o: ExecOptions) => Promise<ExecResult>) {
    const f = await slotFixture(1);
    const sandbox = new FakeSandbox();
    const ran: { cmd: string; held: RunId[] }[] = [];
    const gitExec = sandbox.exec.bind(sandbox);
    sandbox.exec = async (h: SandboxHandle, cmd: readonly string[], o: ExecOptions) => {
      if (cmd[0] === "git") return gitExec(h, cmd, o);
      ran.push({ cmd: cmd.join(" "), held: (await f.slots()).held });
      return cmd.join(" ") === "npm test" ? exit(o) : ok();
    };
    const workdir = tempDir("sf-slot-stop-");
    const dir = join(workdir, GATE_HOOKS_DIR, "r");
    mkdirSync(dir, { recursive: true });
    const gates: GateHooks = {
      allowed_paths: ["src/"], start_sha: "start", base_sha: "base", limits: { max_diff_lines: 1000, max_diff_files: 100 },
      check_commands: [TYPECHECK, TEST], check_env: {}, stop_checks: 3, stop_blocks_used: 0,
    };
    const slot = f.slot(id("a"));
    const t = timers();
    const spec = { run_id: id("a"), sandbox: { id: "h", workdir }, signal: new AbortController().signal, timeout_ms: 60_000, gate_hooks: gates, stop_check_ms: LIMIT, test_slot: slot } as unknown as AgentRunSpec & { gate_hooks: GateHooks; stop_check_ms: number };
    const answers = await gateAnswerer({ dir, spec, sandbox, after: t.after }, spec.signal);
    return { ...f, answers, ran, slot, t, spec };
  }

  it("a wait longer than the hook slack and the backstop margin cuts neither the check nor the run; the block reaches the agent", async () => {
    const s = await stopFixture(async () => ({ ...ok(), exit_code: 1 }));
    // The outside timers a run without a slot gets, and the ones this run gets with its slot.
    const without = hookLimits({ stop_check_ms: s.spec.stop_check_ms, gate_hooks: s.spec.gate_hooks });
    const withSlot = hookLimits(s.spec);
    const wait = without.maxCheckMs + TEST_SLOT_POLL_MS;
    expect(wait).toBeGreaterThan(STOP_HOOK_SLACK_MS);
    expect(wait).toBeGreaterThan(without.stopHookMs);
    expect(wait + LIMIT).toBeLessThanOrEqual(withSlot.stopHookMs);
    expect(s.spec.timeout_ms + wait + LIMIT).toBeLessThanOrEqual(s.spec.timeout_ms + withSlot.maxCheckMs);
    expect(withSlot).toEqual({ stopHookMs: without.stopHookMs + TEST_SLOT_WAIT_CEILING_MS, maxCheckMs: without.maxCheckMs + 4 * TEST_SLOT_WAIT_CEILING_MS });

    await s.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
    const answer = s.answers.answer({ event: "stop" });
    const run = runDeadline(1_000, () => s.answers.checking() || s.slot.waiting(), s.t.after);
    for (let waited = 0; waited < wait; waited += TEST_SLOT_POLL_MS) {
      // The other run's heartbeat renews its slot, so this run keeps waiting past the other's lease.
      await s.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
      s.t.advance(TEST_SLOT_POLL_MS);
      s.clock.advance(TEST_SLOT_POLL_MS);
      await settle();
      expect(s.slot.waiting()).toBe(true);
    }
    expect(run.signal.aborted).toBe(false);
    expect(s.answers.stopTimeout()).toBeNull();
    // The grant: the check runs, fails, and its block is the answer the agent gets.
    await s.store.releaseTestSlot(id("other"), NOW);
    s.clock.advance(TEST_SLOT_POLL_MS);
    const a = await answer;
    expect(s.ran.at(-1)).toEqual({ cmd: "npm test", held: [id("a")] });
    expect(a?.block.check).toBe("npm test");
    expect(s.answers.stopTimeout()).toBeNull();
    expect(run.signal.aborted).toBe(false);
    // Not waiting and no check open: the run timeout counts again and ends the run.
    s.t.advance(1_000);
    expect(run.signal.aborted).toBe(true);
  });

  it("runs the full test command under the slot and frees it, also when the check fails", async () => {
    const s = await stopFixture(async () => ({ ...ok(), exit_code: 1 }));
    const a = await s.answers.answer({ event: "stop" });
    expect(a?.block.check).toBe("npm test");
    expect(s.ran).toEqual([{ cmd: "npm run typecheck", held: [] }, { cmd: "npm test", held: [id("a")] }]);
    expect(await s.slots()).toEqual({ held: [], waiting: [] });
  });

  it("while it waits for a slot, neither its limit nor the run timeout runs; its limit starts at the grant", async () => {
    let finish: ((r: ExecResult) => void) | null = null;
    const s = await stopFixture((o) => new Promise((resolve) => {
      finish = resolve;
      o.signal?.addEventListener("abort", () => resolve({ ...ok(), exit_code: null, signal: "SIGKILL" }), { once: true });
    }));
    await s.store.takeTestSlot({ holder: id("other"), cap: 1, lease_ms: LEASE, merge_check: false });
    const answer = s.answers.answer({ event: "stop" });
    await settle();
    expect(s.slot.waiting()).toBe(true);
    // The run timeout holds while a Stop check (its wait included) is open.
    expect(s.answers.checking()).toBe(true);
    const run = runDeadline(1_000, () => s.answers.checking() || s.slot.waiting(), s.t.after);
    s.t.advance(5 * LIMIT);
    await settle();
    expect(run.signal.aborted).toBe(false);
    expect(s.answers.stopTimeout()).toBeNull();
    expect(s.ran.map((x) => x.cmd)).toEqual(["npm run typecheck"]);
    // The grant: the test command starts, and the limit counts from here.
    await s.store.releaseTestSlot(id("other"), NOW);
    s.clock.advance(TEST_SLOT_POLL_MS);
    await settle();
    expect(s.ran.at(-1)).toEqual({ cmd: "npm test", held: [id("a")] });
    s.t.advance(LIMIT - 2_000);
    await settle();
    expect(s.answers.stopTimeout()).toBeNull();
    s.t.advance(3_000);
    expect(await answer).toBeNull();
    expect(s.answers.stopTimeout()).toEqual({ check: "npm test", ms: LIMIT });
    expect(finish).not.toBeNull();
    expect(await s.slots()).toEqual({ held: [], waiting: [] });
    run.stop();
  });
});

describe("the worker's checks", () => {
  it("a pre-push check list opts in: the full test command runs under the run's slot, its time limit from the grant", async () => {
    const f = await pipeline({});
    const run = { id: id("prepush") } as Run;
    // Fill the host, so the run waits for its slot.
    const cap = testSlotCap(f.w1.live.values().test_slots, availableParallelism());
    for (let i = 0; i < cap; i++) await f.store.takeTestSlot({ holder: id(`busy${i}`), cap, lease_ms: LEASE, merge_check: false });
    const db = storeSql(f.store);
    const ran: { cmd: string; held: boolean; timeout_ms: number | undefined; at: number }[] = [];
    const exec = f.sandbox.exec.bind(f.sandbox);
    f.sandbox.exec = async (h, cmd, o) => {
      if (cmd[0] !== "git") ran.push({ cmd: cmd.join(" "), held: (await readTestSlots(db, f.clock.now().toISOString())).held.includes(run.id), timeout_ms: o.timeout_ms, at: f.clock.now().getTime() });
      return exec(h, cmd, o);
    };
    const handle = { id: "h", workdir: "/w" } as SandboxHandle;
    const done = f.w1.runCheckList(run, handle, new AbortController().signal, { commands: [TYPECHECK, TEST], slot: true });
    await settle();
    expect(ran.map((x) => x.cmd)).toEqual(["npm run typecheck"]);
    expect((await readTestSlots(db, f.clock.now().toISOString())).waiting).toEqual([run.id]);
    await f.store.releaseTestSlot(id("busy0"), NOW);
    f.clock.advance(TEST_SLOT_POLL_MS);
    const grant = f.clock.now().getTime();
    expect((await done).failed).toBeNull();
    expect(ran.at(-1)).toEqual({ cmd: "npm test", held: true, timeout_ms: f.w1.cfg.run_timeout_ms, at: grant });
    expect(ran[0]!.held).toBe(false);
    expect((await readTestSlots(db, f.clock.now().toISOString())).held).not.toContain(run.id);
    // Without the opt-in (update, resolve, screenshot, implement sync) the same list takes no slot.
    const plain: string[] = [];
    f.sandbox.exec = async (h, cmd, o) => {
      if (cmd[0] !== "git" && (await readTestSlots(db, f.clock.now().toISOString())).held.includes(run.id)) plain.push(cmd.join(" "));
      return exec(h, cmd, o);
    };
    await f.w1.runCheckList(run, handle, new AbortController().signal, { commands: [TEST] });
    expect(plain).toEqual([]);
  });

  it("a merge check runs its full test command under the run's slot and frees it after; the install takes none", async () => {
    const f = await pipeline({ config: { repo: { ...config.repo, check_commands: [TYPECHECK, TEST] } } });
    const db = storeSql(f.store);
    const held: [string, RunId[]][] = [];
    const exec = f.sandbox.exec.bind(f.sandbox);
    f.sandbox.exec = async (h, cmd, o) => {
      if (cmd[0] !== "git" && cmd[0] !== "cat") held.push([cmd.join(" "), (await readTestSlots(db, f.clock.now().toISOString())).held]);
      return exec(h, cmd, o);
    };
    const { item } = await f.store.createWorkItem(issue(7), system);
    const moved = await f.store.transition({
      id: item.id, expected_version: item.version, actor: system, reason: "test_setup", patch: {},
      enqueue: { kind: "merge-check", idempotency_key: "mc-1", input: { merge_check: { base_ref: "main", branches: [`factory/${item.id}`] } } },
    });
    if (!moved.ok) throw new Error("setup");
    expect(await requestThenTick(f.store, f.clock, () => f.w1.tick())).toBe(true);
    const run = (await f.runs(moved.item, "merge-check"))[0]!;
    expect(run.outcome).toMatchObject({ status: "succeeded", data: { result: "green" } });
    expect(held.find(([c]) => c === "npm test")?.[1]).toEqual([run.id]);
    expect(held.filter(([c]) => c !== "npm test").every(([, h]) => h.length === 0)).toBe(true);
    expect(await readTestSlots(db, f.clock.now().toISOString())).toEqual({ held: [], waiting: [] });
  });
});

describe("the waiting row", () => {
  it("expires with its lease, so a waiter that died leaves the display", async () => {
    const f = await slotFixture(1);
    await recordTestSlotWait(f.store, f.clock.now(), { holder: id("a"), lease_ms: LEASE });
    expect((await f.slots()).waiting).toEqual([id("a")]);
    // A waiting row counts against no cap.
    expect(await f.store.takeTestSlot({ holder: id("b"), cap: 1, lease_ms: LEASE, merge_check: false })).toBe(true);
    f.clock.advance(LEASE);
    expect(await f.slots()).toEqual({ held: [], waiting: [] });
  });
});

describe("the factory and a CLI session on one host", () => {
  it("two processes on one database never hold more slots than the cap, and a crashed one's slot is freed", async () => {
    const path = join(tempDir("sf-slot-two-"), "factory.db");
    const { clock } = await newStore();
    const open = () => new SqlFactoryStore(new SqliteDriver(path), clock);
    const factory = open(), cli = open();
    await factory.migrate();
    const live = { values: () => ({ test_slots: 2, lease_ms: LEASE }) };
    const slots = new TestSlots({ d: { store: factory, clock, log: { warn: () => {} } }, cfg: { repo: { test_command: TEST } }, live });
    const finish = finishSlot({ store: cli, clock, config: { ...config, repo: { ...config.repo, test_command: TEST } }, live: live as never }, { warn: () => {} } as never);
    const ends: (() => void)[] = [];
    const run = async () => {
      await new Promise<void>((r) => ends.push(r));
      return { results: [], failed: null };
    };
    const signal = new AbortController().signal;
    // Another process took a slot and died: its row stays until its lease ends.
    expect(await factory.takeTestSlot({ holder: id("crashed"), cap: 2, lease_ms: LEASE, merge_check: false })).toBe(true);
    const session = finish(id("session"));
    const first = session.runChecks([TEST], signal, run, undefined, "interactive");
    await settle();
    expect(ends).toHaveLength(1);
    // The session and the crashed run fill the host, so the factory's run waits.
    const second = slots.run({ id: id("worker"), kind: "implement", attempt: 1 }, [TEST], signal, true, run);
    await settle();
    clock.advance(LEASE / 2);
    await settle();
    expect(ends).toHaveLength(1);
    expect(await cli.listTestSlotHolds()).toEqual([id("crashed"), id("session")]);
    // The session renews and the crashed run does not: its slot goes to the waiting run when its lease ends.
    await session.renew();
    clock.advance(LEASE / 2);
    await settle();
    expect(ends).toHaveLength(2);
    expect(await cli.listTestSlotHolds()).toEqual([id("session"), id("worker")]);
    ends[0]!();
    await first;
    ends[1]!();
    await second;
    expect(await cli.listTestSlotHolds()).toEqual([]);
  });
});
