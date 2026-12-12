import { describe, expect, it } from "vitest";
import migration from "../src/controller/migrations/20261212T1737-controller-merge-queue-suspect.migration.js";
import { MergeQueueStore, queueId } from "../src/controller/actors/merge-queue/merge-queue.store.js";
import type { MigrationDb, SqlDriver } from "../src/state/index.js";
import { newStore } from "./helpers/store.js";

// The merge queue's failure memory (design 10-event-driven): controller_merge_queue_entries gains a nullable
// `suspect_head`. Additive: an entry stored before reads null (no suspect), and a rerun changes nothing.

const mdb = (db: SqlDriver): MigrationDb => ({ dialect: "sqlite", all: (q, p) => db.all(q, p), run: (q, p) => db.run(q, p) });

describe("20261212T1737-controller-merge-queue-suspect", () => {
  it("keeps an entry stored before as no suspect, and a rerun keeps a stored head", async () => {
    const db = (await newStore()).store.db;
    const q = new MergeQueueStore(db, () => "2026-12-12T00:00:00.000Z");
    const { queue_id } = await q.queue("p", "main");
    expect(queue_id).toBe(queueId("p", "main"));
    await q.enter({ entry_id: "mqe_1", queue_id, work_item_id: "wi_1", entered_by: "local:me", merge_key: "k", detail: {} });
    await db.run("ALTER TABLE controller_merge_queue_entries DROP COLUMN suspect_head");
    await migration.up(mdb(db));
    expect(await q.entry("mqe_1")).toMatchObject({ state: "queued", suspect_head: null });
    expect(await q.move("mqe_1", "queued", "queued", { suspect_head: "abc" })).toBe(true);
    await migration.up(mdb(db));
    // A move that leaves the field out keeps it.
    await q.move("mqe_1", "queued", "checking", { run_key: "r" });
    expect(await q.entry("mqe_1")).toMatchObject({ suspect_head: "abc" });
  });
});
