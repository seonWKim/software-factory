import { describe, expect, it } from "vitest";
import { alice, waitFor } from "./helpers/fakes/config.js";
import { system } from "./helpers/store.js";
import { harness, started } from "./helpers/harness.js";

describe("session end without a PR", () => {
  const released = { stage: "RUNNING", blocked_on: "human", blocked_reason: "session_released" };

  it("abandon ends the run as failed `abandoned`, keeps the run folder, and the controller releases the item", async () => {
    const h = await started();
    const { it0 } = h;
    expect((await h.sessions.abandon({ tokens: 40 })).ok).toBe(true);
    expect((await h.runs(it0.id, "interactive"))[0]).toMatchObject({ status: "failed", outcome: { status: "failed", error_code: "abandoned" } });
    expect(h.sandbox.destroyed).toBe(0); // the run folder is kept too
    await h.controller.tickRuns();
    expect(await h.item(it0.id)).toMatchObject({ ...released, token_cost: 40 });
    expect((await h.runs(it0.id)).filter((x) => x.status === "queued")).toEqual([]);
    // Released: the next start succeeds and clears the block.
    expect((await h.start(it0.id)).ok).toBe(true);
    expect(await h.item(it0.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", blocked_reason: null });
    expect((await h.runs(it0.id, "interactive")).map((x) => x.status)).toEqual(["failed", "running"]);
  });

  it("an expired session lease is ended by the reaper as `session_lost`, never requeued; the controller releases the item", async () => {
    const h = await started();
    const { it0, file } = h;
    await h.sessions.note({ tokens: 75 });
    // While `start` runs, its heartbeat renews the lease; Ctrl-C stops it without ending the run.
    const lease = async () => (await h.runs(it0.id, "interactive"))[0]!.lease!.expires_at;
    const [first, stop] = [await lease(), new AbortController()];
    const beating = h.sessions.heartbeat(file, stop.signal);
    h.clock.advance(h.cfg.heartbeat_ms);
    await waitFor(async () => (await lease()) > first, "a renewed lease");
    stop.abort();
    expect(await beating).toBe("stopped");
    h.clock.advance(h.cfg.lease_ms + 1); // no heartbeat any more
    await h.controller.tickReaper();
    expect((await h.runs(it0.id, "interactive"))[0]).toMatchObject({ status: "failed", attempt: 1, lease: null, outcome: { error_code: "session_lost" } });
    await h.controller.tickRuns();
    expect(await h.item(it0.id)).toMatchObject({ ...released, token_cost: 75 });
    expect((await h.runs(it0.id)).filter((x) => x.status === "queued" || x.status === "running")).toEqual([]);
    const beat = h.sessions.heartbeat(file, new AbortController().signal); // the stopped terminal's lease is gone
    h.clock.advance(h.cfg.heartbeat_ms);
    expect(await beat).toBe("ended");
    expect(h.files.files.size).toBe(0);
  });

  it("the `session_lost` detail names the last heartbeat, the run's updated_at before the reaper's write, in ISO 8601", async () => {
    const h = await started();
    const { it0, file } = h;
    const stop = new AbortController();
    const beating = h.sessions.heartbeat(file, stop.signal);
    const before = (await h.runs(it0.id, "interactive"))[0]!.updated_at;
    h.clock.advance(h.cfg.heartbeat_ms);
    await waitFor(async () => (await h.runs(it0.id, "interactive"))[0]!.updated_at > before, "a heartbeat");
    stop.abort();
    await beating;
    const last = (await h.runs(it0.id, "interactive"))[0]!.updated_at;
    expect(last).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    h.clock.advance(h.cfg.lease_ms + 1);
    await h.controller.tickReaper();
    const run = (await h.runs(it0.id, "interactive"))[0]!;
    expect(run.outcome).toMatchObject({ error_code: "session_lost", detail: `the session's lease expired; last heartbeat at ${last}` });
    expect(run.updated_at).not.toBe(last);
  });

  describe("/retry on the released item (design 04-spec-gate-commands, 2026-11-22)", () => {
    /** A harness whose session on `it0` was abandoned and released, and a `/retry` with `note` sent as comment `id`. */
    const released_ = async () => {
      const h = await started();
      await h.sessions.abandon({});
      await h.controller.tickRuns();
      expect(await h.item(h.it0.id)).toMatchObject(released);
      const retry = async (id: string, note?: string) => {
        await h.controller.handleEvent({ kind: "retry_requested", source: h.it0.source, comment_id: id, requester: alice, ...(note === undefined ? {} : { note }) });
        await h.controller.tickOutbox();
      };
      const refusals = (id: string) => h.source.comments.filter((c) => c.marker === `<!-- factory:refused:${id} -->`);
      return { ...h, retry, refusals };
    };

    it("`/retry +paths` adds the paths and queues the implement run with a new key in one transition; a new session takes it over", async () => {
      const h = await released_();
      const [before, changes] = [await h.item(h.it0.id), (await h.store.listStateChanges(h.it0.id)).length];
      await h.retry("r1", "+paths src/worker/index.ts");
      const after = await h.item(h.it0.id);
      expect(after).toMatchObject({ stage: "RUNNING", blocked_on: "none", blocked_reason: null, restart_count: before.restart_count + 1, version: before.version + 1 });
      expect(after.allowed_paths).toEqual([...before.allowed_paths, "src/worker/index.ts"]);
      const added = await h.store.listStateChanges(h.it0.id);
      expect(added.slice(changes).map((c) => c.reason)).toEqual(["retry_requested"]);
      expect(added.at(-1)!.detail).toMatchObject({ added_paths: JSON.stringify(["src/worker/index.ts"]) });
      const queued = (await h.runs(h.it0.id, "implement")).filter((x) => x.status === "queued");
      expect(queued).toHaveLength(1);
      expect(h.refusals("r1")).toEqual([]);
      // The existing takeover rule: a new `interactive start` cancels the queued implement run and starts the session.
      expect((await h.start(h.it0.id)).ok).toBe(true);
      expect((await h.store.getRun(queued[0]!.id))!.status).toBe("cancelled");
      expect((await h.store.listStateChanges(h.it0.id)).at(-1)).toMatchObject({ reason: "session_started", detail: { taken_over: queued[0]!.id } });
    });

    it("`/retry` with no paths queues the implement run and leaves allowed_paths and tier as they were", async () => {
      const h = await released_();
      const before = await h.item(h.it0.id);
      await h.retry("r2");
      const after = await h.item(h.it0.id);
      expect(after).toMatchObject({ blocked_on: "none", blocked_reason: null, restart_count: before.restart_count + 1, allowed_paths: before.allowed_paths, tier: before.tier });
      expect((await h.runs(h.it0.id, "implement")).map((x) => x.status)).toEqual(["queued"]);
    });

    it("a refused path changes nothing and gets one reply, also when sent twice", async () => {
      const h = await released_();
      for (const [id, note] of [["r3", "+paths ../x.ts"], ["r4", "+paths src/**/*.ts"], ["r5", "+paths /etc/x"]] as const) {
        const before = await h.snapshot(h.it0.id);
        await h.retry(id, note);
        await h.retry(id, note);
        expect(await h.snapshot(h.it0.id)).toBe(before);
        expect(h.refusals(id)).toHaveLength(1);
      }
    });

    it("on an item released outside RUNNING there is no failed run to retry", async () => {
      const h = await harness();
      const it0 = await h.running(1, ["src/a/"], 2, { stage: "REVIEW", blocked_on: "human", blocked_reason: "session_released" });
      const before = await h.snapshot(it0.id);
      await h.controller.handleEvent({ kind: "retry_requested", source: it0.source, comment_id: "r6", requester: alice });
      await h.controller.tickOutbox();
      expect(await h.snapshot(it0.id)).toBe(before);
      expect(h.source.comments.find((c) => c.marker === "<!-- factory:refused:r6 -->")!.body).toContain("there is no failed run to retry");
    });
  });

  it("--tokens takes a whole number of 0 or more; the latest total is added to token_cost once, when the run ends", async () => {
    const h = await started();
    const { it0 } = h;
    for (const [tokens, ok] of [[-1, false], [1.5, false], [0, true], [500, true]] as const) expect((await h.sessions.note({ tokens })).ok).toBe(ok);
    expect((await h.item(it0.id)).token_cost).toBe(0);
    await h.sessions.abandon({ tokens: 900 });
    for (let i = 0; i < 2; i++) await h.controller.tickRuns();
    expect((await h.item(it0.id)).token_cost).toBe(900);
  });

  it("a finished session on an item closed meanwhile is ignored, and its reported tokens still land in token_cost", async () => {
    const h = await started();
    const { it0 } = h;
    expect((await h.sessions.finish({ tokens: 300 })).ok).toBe(true);
    const cur = await h.item(it0.id);
    await h.store.transition({ id: it0.id, expected_version: cur.version, actor: system, reason: "x", patch: { stage: "CLOSED", close_reason: "completed" } });
    for (let i = 0; i < 2; i++) await h.controller.tickRuns();
    expect(await h.item(it0.id)).toMatchObject({ stage: "CLOSED", token_cost: 300 });
    expect((await h.store.listStateChanges(it0.id)).at(-1)).toMatchObject({ reason: "run_ignored" });
  });
});
