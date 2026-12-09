import { afterEach, describe, expect, it, vi } from "vitest";
import type { UserId } from "../src/shared/types.js";
import { reconcileSourceId } from "../src/shared/sandbox.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { recordAction } from "../src/outbound/intents.js";
import type { SqlDriver } from "../src/state/index.js";
import { PROJECT_KEY, issue, system } from "./helpers/store.js";
import { setup, type Overview } from "./helpers/system-actions.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("system actions: a local base whose reconcile with origin failed (design 05-sources, Base reconcile)", () => {
  /** One local merge's base push of `base`, as a delivered merge stores it; `delivered` is its outcome once pushed. */
  async function push(store: FactoryStore, clock: FakeClock, n: number, base: string, delivered?: { pushed: string } | { conflicts: string[]; remote?: string }) {
    const db = (store as unknown as { db: SqlDriver }).db;
    const { item } = await store.createWorkItem(issue(n), system);
    const key = `push_base:${item.id}:${n}`;
    const now = clock.now().toISOString();
    await recordAction(db, { action: "push_base", target: { type: "git", id: `local:${base}:push`, link: "" }, work_item_id: item.id, key, args: { base_ref: base, merge_sha: String(n), message: "m" } }, now);
    if (delivered) await db.run("UPDATE outbound_actions SET delivered_at = ?, delivered_ref = ? WHERE intent_key = ?", [now, JSON.stringify(delivered), key]);
  }
  /** The reconcile item of `base` at origin's `remote`, moved to `patch`. */
  async function reconcile(store: FactoryStore, base: string, remote: string, patch: Parameters<FactoryStore["transition"]>[0]["patch"]) {
    const { item } = await store.createWorkItem({ source: { type: "local", id: reconcileSourceId(base, remote), link: "" }, requester_id: system.id as UserId, project: PROJECT_KEY, problem: "p", resources: [] }, system);
    await store.transition({ id: item.id, expected_version: item.version, patch, actor: system, reason: "seed" });
    return item.id;
  }
  const conflictRows = (o: Overview) => o.system_actions.filter((a) => a.code === "base_push_conflict");
  const R = "c".repeat(40);

  it("no row while the reconcile runs or before it is filed; one row once it waits on a person; a push that lands removes it", async () => {
    const { overview, store, clock } = await setup();
    await push(store, clock, 1, "main");
    expect(conflictRows(await overview())).toEqual([]);

    await push(store, clock, 2, "main", { conflicts: ["a.txt", "src/c.txt"], remote: R });
    // The reconcile does it by itself: nothing asks the owner.
    expect(conflictRows(await overview())).toEqual([]);
    const id = await reconcile(store, "main", R, { stage: "RUNNING" });
    expect(conflictRows(await overview())).toEqual([]);

    const item = (await store.getWorkItem(id))!;
    await store.transition({ id, expected_version: item.version, patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_conflict_pending" }, actor: system, reason: "resolve_failed" });
    const rows = conflictRows(await overview());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text).toBe("The reconcile of local main with origin failed");
    expect(rows[0]!.command).toContain("a.txt, src/c.txt");
    expect(rows[0]!.command).toContain("2 local merges waiting");
    expect(rows[0]!.command).toContain(id);

    await push(store, clock, 3, "main", { pushed: "p" });
    expect(conflictRows(await overview())).toEqual([]);
  });

  it("a failed reconcile of another base names that base, and asks nothing for this one", async () => {
    const { overview, store, clock } = await setup();
    await push(store, clock, 1, "trunk", { conflicts: ["x.txt"], remote: R });
    await push(store, clock, 2, "main", { conflicts: ["y.txt"], remote: R });
    await reconcile(store, "trunk", R, { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" });
    const rows = conflictRows(await overview());
    expect(rows.map((r) => r.text)).toEqual(["The reconcile of local trunk with origin failed"]);
    expect(rows[0]!.command).toContain("1 local merge waiting");
  });
});
