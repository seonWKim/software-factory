import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_COORDINATION } from "../src/core/coordination.js";
import { RESERVATION_MS, Sessions, WAIT_POLL_MS } from "../src/core/session.js";
import type { LocalRoute } from "../src/core/worker-deps.js";
import { settingValues } from "../src/shared/settings-values.js";
import type { UserId, WorkItem, WorkItemId } from "../src/shared/types.js";
import { STORE_BRANCH } from "../src/shared/tool-broker.js";
import { FakeSandbox } from "./helpers/fakes/runner.js";
import { FakeBroker } from "./helpers/fakes/broker.js";
import { alice, config, issueRef, mallory, waitFor } from "./helpers/fakes/config.js";
import { claimNext } from "./helpers/bus-claim.js";
import { issue, system } from "./helpers/store.js";
import { type H, SPEC, SPEC_TEXT, STRICT, W1, harness } from "./helpers/harness.js";

describe("session start", () => {
  it("creates the work item when the issue has none, and uses the existing one otherwise", async () => {
    const h = await harness();
    const r = await h.start("7", { spec: SPEC_TEXT });
    const created = (await h.store.getWorkItemBySource("github_issue", issueRef(7).id))!;
    expect(r.ok).toBe(true);
    expect(created).toMatchObject({ title: "Session issue", requester_id: "github:666" }); // the issue's author, as at intake
    expect(r.lines).toContain(`created work item ${created.id} for o/r#7`);
    const existing = await h.running(8, ["src/b/"]); // not src/a/: that overlaps the open session on #7
    const again = await h.start("#8");
    expect(again.ok).toBe(true);
    expect(h.issues.asked).toEqual([7]);
    expect(await h.runs(existing.id, "interactive")).toHaveLength(1);
    expect(again.lines.join("\n")).not.toContain("created work item");
  });

  it("stores one interactive run, running with a lease, with the person's user ID as its actor; the folder is on the item's branch", async () => {
    const h = await harness();
    const it0 = await h.running(1);
    const r = await h.start(it0.id);
    const all = await h.runs(it0.id);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ kind: "interactive", status: "running", attempt: 1, actor_id: "github:1", lease: { owner: "session:host:1", token: 1 } });
    const change = (await h.store.listStateChanges(it0.id)).at(-1)!;
    expect(change).toMatchObject({ reason: "session_started", actor: { kind: "user", id: "github:1" }, detail: { run_id: all[0]!.id, spec_source: "triage" } });
    expect(h.sandbox.created).toEqual([{ repo: "/repo", branch: `factory/${it0.id}`, base_ref: "main" }]);
    expect(r.lines).toContain("run folder: /wt/1");
    expect(r.file).toMatchObject({ work_item_id: it0.id, run_id: all[0]!.id, token: 1 });
  });

  describe("is refused with nothing changed", () => {
    const unchanged = async (h: H, id: WorkItemId, extra: { spec?: string } = {}, person = alice) => {
      const before = await h.snapshot(id);
      const made = h.sandbox.created.length;
      const r = await h.sessions.start({ target: id, person, ...extra });
      expect(r.ok).toBe(false);
      expect(await h.snapshot(id)).toBe(before);
      expect(h.sandbox.created.length).toBe(made); // refused before any run folder was made
      return r.lines.join("\n");
    };

    it("for a CLOSED item, an item in REVIEW, a READY item (naming /approve), no allowed_paths, or not the owner", async () => {
      const h = await harness();
      expect(await unchanged(h, (await h.running(1, ["src/a/"], 2, { stage: "CLOSED", close_reason: "wont_do" })).id)).toMatch(/closed/);
      expect(await unchanged(h, (await h.running(2, ["src/a/"], 2, { stage: "REVIEW", change_ref: "5" })).id)).toMatch(/in review \(PR #5\)/);
      const ready = await h.running(3, ["src/a/"], 2, { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
      expect(await unchanged(h, ready.id)).toContain("`/approve`");
      expect(await unchanged(h, (await h.running(4, [])).id)).toMatch(/no allowed_paths/);
      expect(await unchanged(h, (await h.running(5)).id, {}, mallory)).toMatch(/only the owner may send this command/);
      expect(h.files.files.size).toBe(0);
    });

    it("for an item with a running implement-type run, or an open session", async () => {
      const h = await harness();
      const it0 = await h.running(1);
      await h.enqueue(it0, "implement", "i1");
      await claimNext(h.store, h.clock, W1, ["implement"]);
      expect(await unchanged(h, it0.id)).toMatch(/running implement run/);
      const it2 = await h.running(3, ["src/c/"]);
      expect((await h.start(it2.id)).ok).toBe(true);
      expect(await unchanged(h, it2.id)).toMatch(/already has an open session/);
    });

    it("never: a queued implement or update run is cancelled and the interactive task takes the item over", async () => {
      const h = await harness();
      for (const [n, kind] of [[1, "implement"], [2, "update"]] as const) {
        const it0 = await h.running(n, [`src/t${n}/`]);
        await h.enqueue(it0, kind, `${kind}-${n}`);
        const r = await h.start(it0.id);
        expect(r.ok).toBe(true);
        expect(r.lines.join("\n")).toMatch(/took over the item: cancelled the queued worker run run_/);
        const runs = await h.store.listRuns(it0.id);
        expect(runs.find((x) => x.kind === kind)?.status).toBe("cancelled");
        expect(runs.find((x) => x.kind === "interactive")?.status).toBe("running");
        // No worker can claim the branch afterwards.
        expect(await claimNext(h.store, h.clock, W1, [kind])).toBeNull();
      }
    });

    it("when a running implement-type run of another item has overlapping allowed_paths", async () => {
      const h = await harness();
      const other = await h.running(2, ["src/a/x.ts"]);
      await h.enqueue(other, "implement", "i2");
      await claimNext(h.store, h.clock, W1, ["implement"]);
      const it0 = await h.running(1, ["src/a/"]);
      const before = await h.snapshot(it0.id);
      const r = await h.start(it0.id);
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toMatch(/o\/r#2 .* overlaps at cost 1 \(max_coordination_cost 1\): src\/a\/x\.ts/);
      expect(await h.snapshot(it0.id)).toBe(before);
      expect(h.sandbox.destroyed).toBe(1); // the folder made before the store's check is removed again
      expect(h.files.files.size).toBe(0);
      expect((await h.start((await h.running(3, ["src/c/"])).id)).ok).toBe(true);
    });

    it("not when the shared files cost less than the configured max_coordination_cost, as for workers", async () => {
      const h = await harness({ coordination: DEFAULT_COORDINATION });
      const other = await h.running(2, ["src/a/x.ts"]);
      await h.enqueue(other, "implement", "i2");
      await claimNext(h.store, h.clock, W1, ["implement"]);
      const r = await h.start((await h.running(1, ["src/a/"])).id); // src/a/x.ts weighs 1.0, below the default 2.5
      expect(r.ok).toBe(true);
    });

    it("when another item's running run overlaps: its queued implement run stays queued, no attempt and no state change", async () => {
      const h = await harness();
      const other = await h.running(2, ["src/a/x.ts"]);
      await h.enqueue(other, "implement", "i2");
      await claimNext(h.store, h.clock, W1, ["implement"]);
      const it0 = await h.running(1, ["src/a/"]);
      await h.enqueue(it0, "implement", "i1");
      const before = await h.item(it0.id);
      const changes = (await h.store.listStateChanges(it0.id)).length;
      const r = await h.start(it0.id);
      expect(r.ok).toBe(false);
      expect(r.lines.join("\n")).toMatch(/overlaps at cost 1 \(max_coordination_cost 1\)/);
      expect((await h.runs(it0.id, "implement")).map((x) => [x.status, x.attempt, x.outcome])).toEqual([["queued", 0, null]]);
      expect((await h.item(it0.id)).version).toBe(before.version);
      expect(await h.store.listStateChanges(it0.id)).toHaveLength(changes);
      await h.controller.tickRuns(); // nothing finished, so nothing counts toward max_attempts
      expect(await h.item(it0.id)).toMatchObject({ version: before.version, blocked_on: "none" });
    });

    it("for a running interactive or implement run: the item's queued runs stay queued, in the store's own check too", async () => {
      const h = await harness();
      const busy = await h.running(1, ["src/t1/"]);
      await h.enqueue(busy, "implement", "i1");
      await claimNext(h.store, h.clock, W1, ["implement"]);
      await h.enqueue(busy, "update", "u1");
      const open = await h.running(2, ["src/t2/"]);
      expect((await h.start(open.id)).ok).toBe(true);
      await h.enqueue(open, "implement", "i2");
      for (const [it0, why] of [[busy, "implement_run"], [open, "session_open"]] as const) {
        expect(await unchanged(h, it0.id)).toMatch(/running implement run|already has an open session/);
        const cur = await h.item(it0.id);
        const r = await h.store.startSession({
          id: it0.id, expected_version: cur.version, actor: { kind: "user", id: "github:1" as UserId }, patch: {}, reason: "session_started", detail: {}, owner: "o", lease_ms: 60_000, transcript_url: null,
        });
        expect(r).toMatchObject({ ok: false, reason: why });
        expect((await h.runs(it0.id)).filter((x) => x.status === "queued")).toHaveLength(1);
      }
    });

    it("with an invalid --spec file, checked by the triage parser", async () => {
      const h = await harness();
      const { item: it0 } = await h.store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
      expect(await unchanged(h, it0.id, { spec: "not json" })).toMatch(/not JSON/);
      expect(await unchanged(h, it0.id, { spec: JSON.stringify({ ...SPEC, allowed_paths: [] }) })).toMatch(/not a valid spec: allowed_paths/);
      expect(await unchanged(h, it0.id, { spec: JSON.stringify({ ...SPEC, files_to_change: ["src/b/y.ts"] }) })).toMatch(/not covered/);
      expect((await h.start("7", { spec: "{}" })).ok).toBe(false);
      expect(await h.store.getWorkItemBySource("github_issue", issueRef(7).id)).toBeNull(); // nothing created either
    });
  });

  it("on a NEW item cancels its queued triage run and records the spec source on the state change", async () => {
    const h = await harness();
    const { item: it0 } = await h.store.createWorkItem(issue(1), system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
    expect((await h.start(it0.id, { spec: SPEC_TEXT })).ok).toBe(true);
    const triage = (await h.runs(it0.id, "triage"))[0]!;
    expect(triage.status).toBe("cancelled");
    expect(await h.item(it0.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", allowed_paths: ["src/a/"], done_criteria: ["the widget works"], tier: 2 });
    expect((await h.store.listStateChanges(it0.id)).at(-1)!.detail).toMatchObject({ spec_source: "owner" });
    await h.controller.tickRuns(); // the cancelled triage run is acknowledged and ignored
    expect((await h.store.getRun(triage.id))!.acknowledged_at).not.toBeNull();
    expect((await h.item(it0.id)).stage).toBe("RUNNING");
    await h.sessions.abandon({});
    await h.controller.tickRuns();
    await h.start(it0.id); // a later session still names the owner's spec
    expect((await h.store.listStateChanges(it0.id)).at(-1)!.detail).toMatchObject({ spec_source: "owner" });
  });


  it("a run cancelled by an accepted takeover is no attempt and gets no retry: taking over more often than max_attempts never holds the item", async () => {
    const h = await harness();
    const it0 = await h.running(1);
    for (let n = 0; n <= settingValues(h.cfg.project.key, h.cfg.settings).max_attempts; n++) {
      await h.enqueue(it0, "implement", `i${n}`); // a fresh implement run each time, as a /retry after the abandon queues
      const queued = (await h.runs(it0.id, "implement")).filter((x) => x.status === "queued");
      expect(queued).toHaveLength(1);
      const r = await h.start(it0.id);
      expect(r.ok).toBe(true);
      const cancelled = (await h.store.getRun(queued[0]!.id))!;
      expect(cancelled).toMatchObject({ status: "cancelled", outcome: { status: "failed", error_code: "interactive_takeover", infra: false } });
      // One state change: the start itself, naming the run it took over.
      expect((await h.store.listStateChanges(it0.id)).at(-1)).toMatchObject({ reason: "session_started", detail: { taken_over: cancelled.id } });
      await h.controller.tickRuns();
      // The session replaced the run: acknowledged with no retry, so nothing is left queued for a worker after the session.
      expect((await h.store.getRun(cancelled.id))!.acknowledged_at).not.toBeNull();
      expect((await h.store.listStateChanges(it0.id)).at(-1)).toMatchObject({ reason: "run_ignored" });
      expect((await h.runs(it0.id, "implement")).filter((x) => x.status === "queued")).toEqual([]);
      expect((await h.item(it0.id)).blocked_reason).not.toBe("max_attempts");
      await h.sessions.abandon({ id: it0.id });
      await h.controller.tickRuns();
    }
  });

  it("a worker never claims a queued implement-type run whose item overlaps an open session, nor an interactive run", async () => {
    const h = await harness();
    const it0 = await h.running(1, ["src/a/"]);
    await h.start(it0.id);
    const overlapping = await h.running(2, ["src/a/y.ts"]);
    await h.enqueue(overlapping, "implement", "i2");
    const all = ["triage", "implement", "review", "update", "resolve", "interactive"] as const;
    const claim = () => claimNext(h.store, h.clock, W1, all, { coordination: STRICT }); // as the run scheduler passes the config's
    expect(await claim()).toBeNull();
    const free = await h.running(3, ["src/b/"]);
    await h.enqueue(free, "implement", "i3");
    expect((await claim())?.work_item_id).toBe(free.id);
    expect((await h.runs(it0.id, "interactive"))[0]!.lease!.owner).toBe("session:host:1");
    expect((await h.store.pauseWorkers({ count: 5 }, "github:1")).paused).toEqual([W1]); // never the session's owner
    await h.store.resumeWorkers();
    await h.sessions.abandon({ id: it0.id });
    expect((await claim())?.work_item_id).toBe(overlapping.id);
  });
});

describe("session start --wait", () => {
  /** `h` with a NEW item #1 (triage queued) and item #2's implement run running on src/a/x.ts, overlapping SPEC's src/a/. */
  async function busy(o: { local?: LocalRoute } = {}, source?: WorkItem["source"]) {
    const h = await harness(o);
    const other = await h.running(2, ["src/a/x.ts"]);
    await h.enqueue(other, "implement", "i2");
    const run = (await claimNext(h.store, h.clock, W1, ["implement"]))!;
    const { item: it0 } = await h.store.createWorkItem({ ...issue(1), ...(source ? { source } : {}) }, system, { enqueue: { kind: "triage", idempotency_key: "t1" } });
    let sleeps = 0;
    const sleep = h.clock.sleep.bind(h.clock);
    h.clock.sleep = (ms, signal) => (sleeps++, sleep(ms, signal));
    const printed: string[] = [];
    const stop = new AbortController();
    const wait = (sessions = h.sessions) => sessions.start({ target: it0.id, person: alice, spec: SPEC_TEXT, wait: true, signal: stop.signal, progress: (l) => printed.push(l) });
    /** Waits until the start sleeps for the `n`th time. */
    const slept = (n: number) => waitFor(() => sleeps >= n, `sleep ${n}`);
    const endOther = () => h.store.completeRun(run.id, run.lease!.token, { status: "failed", error_code: "x", detail: "", infra: false });
    return { ...h, it0, run, printed, stop, wait, slept, endOther };
  }

  it("waits instead of refusing, reserves the item for this session, and no worker claims its triage run", async () => {
    const h = await busy();
    const p = h.wait();
    await h.slept(1);
    expect(h.printed.join("\n")).toMatch(/waiting: running work on o\/r#2 .* overlaps at cost 1 \(max_coordination_cost 1\): src\/a\/x\.ts/);
    expect(h.printed.join("\n")).toContain("reserved for this session until 2026-01-01T02:00:00.000Z, so triage skips it");
    expect(await h.store.getReservation(h.it0.id)).toMatchObject({ owner: "session:host:1", expires_at: "2026-01-01T02:00:00.000Z" });
    for (const id of [W1, "w2"]) expect(await claimNext(h.store, h.clock, id, ["triage"])).toBeNull();
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "NEW", blocked_on: "none", version: 1 });
    h.stop.abort();
    await p;
  });

  it("does not start while the files stay busy, then starts on the first check after the running run ends", async () => {
    const h = await busy();
    const p = h.wait();
    await h.slept(1);
    for (let n = 2; n <= 4; n++) {
      h.clock.advance(WAIT_POLL_MS);
      await h.slept(n);
      expect(await h.runs(h.it0.id, "interactive")).toEqual([]);
      expect(await h.store.getReservation(h.it0.id)).not.toBeNull();
    }
    expect(h.sandbox.created).toHaveLength(1); // one run folder for the whole wait
    await h.endOther();
    h.clock.advance(WAIT_POLL_MS);
    const r = await p;
    expect(r.ok).toBe(true);
    expect((await h.runs(h.it0.id)).map((x) => [x.kind, x.status])).toEqual([["triage", "cancelled"], ["interactive", "running"]]);
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "RUNNING", allowed_paths: ["src/a/"], done_criteria: ["the widget works"] });
    expect(await h.store.getReservation(h.it0.id)).toBeNull();
    expect(h.files.files.size).toBe(1);
  });

  it("a reservation older than 2 hours ends the wait: no reservation is left and triage claims the item", async () => {
    const h = await busy();
    const p = h.wait();
    await h.slept(1);
    for (let n = 2; n * WAIT_POLL_MS <= RESERVATION_MS + WAIT_POLL_MS; n++) {
      h.clock.advance(WAIT_POLL_MS);
      if (n * WAIT_POLL_MS <= RESERVATION_MS) await h.slept(n);
    }
    const r = await p;
    expect(r).toMatchObject({ ok: false });
    expect(r.lines.join("\n")).toMatch(/the reservation ended .* the item goes to triage as usual/);
    expect(await h.store.getReservation(h.it0.id)).toBeNull();
    expect(h.sandbox.destroyed).toBe(1);
    expect((await claimNext(h.store, h.clock, W1, ["triage"]))?.work_item_id).toBe(h.it0.id);
  });

  it("another session's start on the reserved item is refused naming the reservation, with or without --wait", async () => {
    const h = await busy();
    const p = h.wait();
    await h.slept(1);
    const other = new Sessions({ ...h.deps, owner: "session:host:2" });
    const naming = /reserved by a waiting session \(session:host:1\) until 2026-01-01T02:00:00\.000Z/;
    expect((await other.start({ target: h.it0.id, person: alice, spec: SPEC_TEXT })).lines.join("\n")).toMatch(naming);
    expect((await other.start({ target: h.it0.id, person: alice, spec: SPEC_TEXT, wait: true })).lines.join("\n")).toMatch(naming);
    expect(await h.runs(h.it0.id, "interactive")).toEqual([]);
    expect(await h.store.getReservation(h.it0.id)).toMatchObject({ owner: "session:host:1" });
    h.stop.abort();
    await p;
  });

  it("stopping the wait (Ctrl-C) releases the reservation now and removes the run folder", async () => {
    const h = await busy();
    const p = h.wait();
    await h.slept(1);
    h.stop.abort();
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/stopped waiting: the reservation is released/);
    expect([await h.store.getReservation(h.it0.id), h.sandbox.destroyed, h.files.files.size]).toEqual([null, 1, 0]);
    expect((await claimNext(h.store, h.clock, W1, ["triage"]))?.work_item_id).toBe(h.it0.id);
  });

  it("starts at once with no reservation left when the files are free", async () => {
    const h = await busy();
    await h.endOther();
    expect((await h.wait()).ok).toBe(true);
    expect([await h.store.getReservation(h.it0.id), h.printed]).toEqual([null, []]);
  });

  it("--wait on an item that is not NEW, or with no --spec, is refused with today's message and reserves nothing", async () => {
    const h = await harness();
    const it0 = await h.running(1, ["src/t/"]);
    const r = await h.sessions.start({ target: it0.id, person: alice, spec: SPEC_TEXT, wait: true });
    expect(r.lines.join("\n")).toContain("--spec applies only to a NEW item");
    const { item: fresh } = await h.store.createWorkItem(issue(3), system, { enqueue: { kind: "triage", idempotency_key: "t3" } });
    const n = await h.sessions.start({ target: fresh.id, person: alice, wait: true });
    expect([n.ok, n.lines.join("\n")]).toEqual([false, "refused: the item has no spec yet: pass --spec <file>, or wait for triage and `/approve`"]);
    expect(await h.sessions.start({ target: it0.id, person: alice, wait: true })).toMatchObject({ ok: false });
    expect([await h.store.getReservation(it0.id), await h.store.getReservation(fresh.id), await h.runs(it0.id, "interactive")]).toEqual([null, null, []]);
  });

  it("a local item reserves and starts through the local route with no forge call", async () => {
    const broker = new FakeBroker();
    broker.tools = broker.tools.filter((t) => t.name === STORE_BRANCH); // the local broker has no preflight
    broker.toForge = false;
    const sandbox = new FakeSandbox();
    const h = await busy({ local: { broker, sandbox } }, { type: "local", id: "local-1", link: "local:local-1" });
    const p = h.wait();
    await h.slept(1);
    expect(await h.store.getReservation(h.it0.id)).not.toBeNull();
    await h.endOther();
    h.clock.advance(WAIT_POLL_MS);
    expect((await p).ok).toBe(true);
    expect(await h.item(h.it0.id)).toMatchObject({ stage: "RUNNING" });
    expect(sandbox.created).toHaveLength(1);
    expect([h.sandbox.created, h.broker.calls, h.broker.preflights, h.broker.stores, h.issues.asked]).toEqual([[], [], [], [], []]);
  });
});
