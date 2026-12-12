import { describe, expect, it } from "vitest";
import { MERGE_QUEUED } from "../src/shared/phase.js";
import type { WorkItem } from "../src/shared/types.js";
import { type UiDeps, respond } from "../src/ui/server.js";
import { cleanScanner, issueRef } from "./helpers/fakes/config.js";
import { HOST, READY, SPEC_PENDING, harness, localRef, pageWith } from "./helpers/ui-approve-merge-harness.js";

describe("a pending command shows as its own state; the stored state is unchanged (design 09-dashboard-item-commands)", () => {
  type Row = { id: string; item_phase: string; kind: string | null; why: { reason_code: string; params: Record<string, unknown> }; merge: { enabled: boolean; reason: string | null } };
  const get = async (deps: UiDeps, url: string) => JSON.parse((await respond(deps, { method: "GET", url, host: HOST })).body);
  const row = async (h: Awaited<ReturnType<typeof harness>>, it: WorkItem): Promise<Row> =>
    ((await get(pageWith(h, cleanScanner), "/api/v1/items")).items as Row[]).find((r) => r.id === it.id)!;
  const page = async (h: Awaited<ReturnType<typeof harness>>, it: WorkItem): Promise<Row> => (await get(pageWith(h, cleanScanner), `/api/v1/items/${encodeURIComponent(it.id)}`)).item;

  it("after an Approve and before its run is queued, polls at 0.3 s, 1.5 s and 5 s show it queued, never Stuck, in the list and on the item page", async () => {
    const h = await harness();
    const it1 = await h.itemIn(issueRef(1), SPEC_PENDING);
    await h.post(it1, { command: "approve" });
    expect(await h.runs(it1)).toEqual([]);

    let at = 0;
    for (const t of [300, 1500, 5000]) {
      h.clock.advance(t - at);
      at = t;
      for (const view of [await row(h, it1), await page(h, it1)]) {
        expect(view.item_phase).toBe("queued");
        expect(view.why).toMatchObject({ reason_code: "queued", params: { kind: "implement" } });
      }
      expect((await row(h, it1)).kind).toBe("implement");
    }
    // The controller's pass queues the run: the item is queued by its run now, and the stored state never changed.
    await h.controller.tickCommands();
    expect(await h.runs(it1)).toEqual([{ kind: "implement", status: "queued" }]);
    expect((await row(h, it1)).item_phase).toBe("queued");
    expect(await h.state(it1)).toEqual({ stage: "RUNNING", blocked_on: "none", blocked_reason: null });
  });

  it("a stored Merge reads Merge queued (position N) in the list and on the item page, in request order; merge_queued reads Checking build", async () => {
    const h = await harness();
    const it1 = await h.itemIn(localRef(1), READY);
    const it2 = await h.itemIn(localRef(2), READY);
    await h.post(it2, { command: "merge" });
    await h.post(it1, { command: "merge" });

    for (const [it, n] of [[it2, 1], [it1, 2]] as const) {
      for (const view of [await row(h, it), await page(h, it)]) {
        expect(view.item_phase).toBe("queued");
        expect(view.merge).toEqual({ enabled: false, reason: `Merge queued (position ${n})` });
        expect(view.why).toMatchObject({ reason_code: "queued_at", params: { position: n } });
      }
    }
    // Stored state is unchanged by the dashboard's request (owner answer: the controller moves it).
    expect(await h.state(it1)).toEqual({ stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });

    // The controller's pass enters both into the merge queue, which checks them.
    await h.controller.tickCommands();
    for (const it of [it1, it2]) {
      expect(await h.state(it)).toEqual({ stage: "REVIEW", blocked_on: "ci", blocked_reason: MERGE_QUEUED });
      for (const view of [await row(h, it), await page(h, it)]) expect(view.merge).toEqual({ enabled: false, reason: "Checking build" });
    }
  });

  it("the pending reads: one request read per listed item at merge_pending, none for any other item", async () => {
    const h = await harness();
    const waiting = [await h.itemIn(localRef(1), READY), await h.itemIn(localRef(2), READY)];
    await h.itemIn(issueRef(3), SPEC_PENDING);
    await h.itemIn(issueRef(4), { stage: "RUNNING", blocked_on: "none", blocked_reason: null });
    await h.post(waiting[0]!, { command: "merge" });
    const asked: string[] = [];
    const store = new Proxy(h.store, {
      get(target, key, receiver) {
        const v = Reflect.get(target, key, receiver);
        if (key !== "listAppCommandRequestsForItem" || typeof v !== "function") return typeof v === "function" ? v.bind(target) : v;
        return (id: string, limit: number) => (asked.push(id), v.call(target, id, limit));
      },
    });
    await get({ ...pageWith(h, cleanScanner), store }, "/api/v1/items");
    expect(asked.sort()).toEqual(waiting.map((it) => it.id).sort());
    expect(h.forge.mergeCalls).toEqual([]);
  });
});
