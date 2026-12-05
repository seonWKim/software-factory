// listRunsOfItems and listStateChangesOfItems (design 06-efficiency): the runs and state changes of the items asked
// for, and only those, in one read per 500 items; the same rows as listRuns and listStateChanges give item by item.

import { describe, expect, it } from "vitest";
import type { WorkItemId } from "../src/shared/types.js";
import { BACKENDS, issue, system } from "./helpers/store.js";

describe.each(BACKENDS)("$name store: reads of many items' runs and state changes", ({ make }) => {
  it("answers the rows of exactly the items asked for, past the 500-item chunk, as the one-item reads do", async () => {
    const { store } = await make();
    const ids: WorkItemId[] = [];
    for (let k = 1; k <= 502; k++) {
      const it = (await store.createWorkItem(issue(k), system)).item;
      await store.enqueueRun({ work_item_id: it.id, kind: "triage", idempotency_key: `b${k}` });
      ids.push(it.id);
    }
    const asked = ids.filter((_, i) => i !== 1); // all but the second: 501 items, two chunks
    const runs = await store.listRunsOfItems(asked);
    expect(new Set(runs.map((r) => r.work_item_id))).toEqual(new Set(asked));
    expect(runs).toHaveLength(asked.length);
    const last = asked.at(-1)!;
    expect(runs.filter((r) => r.work_item_id === last)).toEqual(await store.listRuns(last));
    const changes = await store.listStateChangesOfItems(asked);
    expect(changes.some((c) => c.work_item_id === ids[1])).toBe(false);
    expect(changes.filter((c) => c.work_item_id === last)).toEqual(await store.listStateChanges(last));
    expect(new Set(changes.map((c) => c.work_item_id))).toEqual(new Set(asked));
    expect(await store.listRunsOfItems([])).toEqual([]);
  }, 60_000);
});
