// Local items (no PR) under the local merge check: a conflict with the moved local base starts the automatic resolve
// run, and /resolve starts one on request. Real setup is in helpers/merge-record.ts.

import { describe, expect, it } from "vitest";
import { autoResolveKey } from "../src/core/policy.js";
import { FakeForge } from "./helpers/fakes/forge.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { config } from "./helpers/fakes/config.js";
import { system } from "./helpers/store.js";
import { PR, commit, readyItem, setup, updates, LocalSandbox, localItem } from "./helpers/merge-record.js";

describe("merge check: a local item (no PR)", () => {
  it("a conflict with the moved local base starts one automatic resolve run, with no update run and no comment", async () => {
    const { clock, controller, sandbox, store, item, resolves } = await localItem();
    for (let i = 0; i < 3; i++) {
      await controller.tickMergeCheck();
      clock.advance(config.poll_interval_ms);
    }
    expect(await store.getWorkItem(item.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", blocked_reason: null, change_ref: null });
    expect((await resolves()).map((r) => [r.idempotency_key, r.status])).toEqual([[autoResolveKey(item.id, sandbox.base, 1), "queued"]]);
    expect(await updates(store, item.id)).toEqual([]);
    expect((await store.listStateChanges(item.id)).at(-1)).toMatchObject({
      reason: "auto_resolve_started", detail: { cause: "merge_check", base_sha: sandbox.base, attempt: 1, auto_resolve_attempts: 0 },
    });
    expect(await store.listItemMessages(item.id)).toEqual([]);
    expect(await store.getMergeCheck(item.id)).toMatchObject({ mergeable: false, head_sha: "a".repeat(40), base_sha: sandbox.base });
  });

  it("a clean local item waiting for a merge is untouched: no state change, no run, no comment", async () => {
    const { clock, controller, sandbox, store, item } = await localItem();
    sandbox.result = { mergeable: true, conflicts: [] };
    await controller.tickMergeCheck();
    clock.advance(config.poll_interval_ms);
    await controller.tickMergeCheck();
    expect(await store.getWorkItem(item.id)).toEqual(item);
    expect(await store.listRuns(item.id)).toEqual([]);
    expect(await store.listItemMessages(item.id)).toEqual([]);
    expect(sandbox.calls.mergeCheck).toBe(1);
  });

  it("with a forge selected, a conflict with the local base starts the automatic resolve keyed on the local base's commit; nothing is fetched for it", async () => {
    const { controller, sandbox, store, item, resolves } = await localItem({ local_only: false });
    const [main, head] = ["c".repeat(40), "d".repeat(40)];
    sandbox.locals = { main, [`factory/${item.id}`]: head };
    await controller.tickMergeCheck();
    await controller.tickMergeCheck();
    expect(sandbox.calls.fetchBranch).toBe(0);
    expect(sandbox.calls.mergeCheck).toBe(1);
    expect(sandbox.localReads).toEqual(expect.arrayContaining(["main", `factory/${item.id}`]));
    expect(await store.getWorkItem(item.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", change_ref: null });
    expect((await resolves()).map((r) => r.idempotency_key)).toEqual([autoResolveKey(item.id, main, 1)]);
    expect(await updates(store, item.id)).toEqual([]);
    expect((await store.listStateChanges(item.id)).at(-1)).toMatchObject({ reason: "auto_resolve_started", detail: { cause: "merge_check", base_sha: main, attempt: 1 } });
    expect(await store.getMergeCheck(item.id)).toMatchObject({ mergeable: false, head_sha: head, base_sha: main });
  });

  it("with a forge selected, a local item that merges cleanly runs no resolve and nothing changes", async () => {
    const { controller, sandbox, store, item } = await localItem({ local_only: false });
    sandbox.locals = { main: "c".repeat(40), [`factory/${item.id}`]: "d".repeat(40) };
    sandbox.result = { mergeable: true, conflicts: [] };
    await controller.tickMergeCheck();
    expect(await store.getWorkItem(item.id)).toEqual(item);
    expect(await store.listRuns(item.id)).toEqual([]);
    expect(await store.getMergeCheck(item.id)).toMatchObject({ mergeable: true });
  });

  it("with a forge selected, a local item with no local branch is not checked", async () => {
    const { controller, sandbox, store, item } = await localItem({ local_only: false });
    sandbox.locals = { main: "c".repeat(40) };
    await controller.tickMergeCheck();
    expect(sandbox.calls.mergeCheck).toBe(0);
    expect(await store.getMergeCheck(item.id)).toBeNull();
    expect(await store.getWorkItem(item.id)).toEqual(item);
  });

  it("with a forge selected, at the limit of 2 automatic resolve runs for the local base, the item waits on merge_conflict_pending", async () => {
    const { controller, sandbox, store, item, resolves } = await localItem({ local_only: false });
    const main = "c".repeat(40);
    sandbox.locals = { main, [`factory/${item.id}`]: "d".repeat(40) };
    let v = item.version;
    for (const attempt of [1, 2]) {
      const r = await store.transition({
        id: item.id, expected_version: v, patch: {}, actor: system, reason: "seed",
        enqueue: { kind: "resolve", idempotency_key: autoResolveKey(item.id, main, attempt) },
      });
      if (!r.ok) throw new Error(r.reason);
      v = r.item.version;
    }
    await controller.tickMergeCheck();
    expect(await store.getWorkItem(item.id)).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending" });
    expect(await resolves()).toHaveLength(2);
    expect((await store.listStateChanges(item.id)).at(-1)).toMatchObject({ reason: "update_conflict", detail: { cause: "merge_check", auto_resolve_attempts: 2 } });
  });

  it("with a forge selected, a PR item's conflict still starts its update run, not a resolve", async () => {
    const sandbox = new LocalSandbox();
    const source = new FakeSource();
    const { controller, store } = await setup({ sandbox, source, forge: new FakeForge(source) });
    const pr = await readyItem(store, 2);
    sandbox.heads[`factory/${pr.id}`] = "a".repeat(40);
    await controller.tickMergeCheck();
    expect((await updates(store, pr.id)).map((r) => r.idempotency_key)).toEqual([`${pr.id}:update:${PR}:${"a".repeat(40)}:${sandbox.base}`]);
    expect((await store.listRuns(pr.id)).filter((r) => r.kind === "resolve")).toEqual([]);
    expect(sandbox.localReads).toEqual([]);
  });

  it("at the limit of 2 automatic resolve runs for the base, the item waits on merge_conflict_pending; the comment is on its thread", async () => {
    const { controller, sandbox, store, item, resolves } = await localItem();
    let v = item.version;
    for (const attempt of [1, 2]) {
      const r = await store.transition({
        id: item.id, expected_version: v, patch: {}, actor: system, reason: "seed",
        enqueue: { kind: "resolve", idempotency_key: autoResolveKey(item.id, sandbox.base, attempt) },
      });
      if (!r.ok) throw new Error(r.reason);
      v = r.item.version;
    }
    await controller.tickMergeCheck();
    expect(await store.getWorkItem(item.id)).toMatchObject({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending" });
    expect(await resolves()).toHaveLength(2);
    expect((await store.listStateChanges(item.id)).at(-1)).toMatchObject({ reason: "update_conflict", detail: { cause: "merge_check", auto_resolve_attempts: 2 } });
    const [note] = await store.listItemMessages(item.id);
    expect(note!.marker).toBe(`<!-- factory:auto-resolve-limit:${item.id}:${sandbox.base} -->`);
    expect(note!.body).toContain(`The local branch \`factory/${item.id}\` still conflicts`);
    expect(note!.body).not.toContain("PR #");
    expect((await store.listDeliveries(item.id)).filter((d) => /\/pull\//.test(d.target.link))).toEqual([]);
  });

  it("/resolve on a local item waiting for a merge whose branch conflicts starts a resolve run under a new key", async () => {
    const { controller, sandbox, store, item, resolves, resolveEvent } = await localItem();
    await controller.handleEvent(resolveEvent("c1"));
    expect(sandbox.probes).toBe(1);
    expect(await store.getWorkItem(item.id)).toMatchObject({ stage: "RUNNING", blocked_on: "none", restart_count: 1 });
    expect((await resolves()).map((r) => [r.idempotency_key, r.input])).toEqual([[`${item.id}:resolve:l0:r1`, { notes: "keep both" }]]);
    expect((await store.listStateChanges(item.id)).at(-1)).toMatchObject({ reason: "resolve_requested" });
  });

  it("/resolve on a local item waiting for a merge that merges cleanly is refused with the usual reply, and nothing changes", async () => {
    const { controller, sandbox, store, item, resolveEvent } = await localItem();
    sandbox.local = [];
    await controller.handleEvent(resolveEvent("c2"));
    expect(await store.getWorkItem(item.id)).toEqual(item);
    expect(await store.listRuns(item.id)).toEqual([]);
    const [reply] = await store.listItemMessages(item.id);
    expect(reply!.marker).toBe("<!-- factory:refused:c2 -->");
    expect(reply!.body).toContain("the item is not waiting on a merge conflict");
  });

  it("/resolve on a local item on merge_conflict_pending starts a resolve run under a new key each time", async () => {
    const { controller, store, item, resolves, resolveEvent } = await localItem();
    const pending = async () => {
      const cur = (await store.getWorkItem(item.id))!;
      const r = await store.transition({
        id: item.id, expected_version: cur.version, actor: system, reason: "seed",
        patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending" },
      });
      if (!r.ok) throw new Error(r.reason);
    };
    await pending();
    await controller.handleEvent(resolveEvent("c3"));
    await pending();
    await controller.handleEvent(resolveEvent("c4"));
    expect((await resolves()).map((r) => r.idempotency_key)).toEqual([`${item.id}:resolve:l0:r1`, `${item.id}:resolve:l0:r2`]);
  });
});
