// items.list's unchanged_days (design 04-chat-status): "are there tasks that are stale?" is answered from the items that
// have not changed for that long, the oldest first, and their full count, also when the chat's copy of the list is cut.

import { describe, expect, it } from "vitest";
import { registryOf } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import { CALL_FEATURE_ROWS } from "../src/core/trim-result.js";
import { LIST_LIMIT } from "../src/ui/list.js";
import { Withholder } from "../src/ui/withhold.js";
import { get, json, make, seeded } from "./ui-api-fixtures.js";

type Rows = { total: number; items: { id: string; updated_at: string }[] };
const DAY_MS = 86_400_000;

/** The seeded store three days on, with one item changed today. */
async function aged() {
  const s = await seeded();
  const before = await json<Rows>(s.d, "/api/v1/items");
  s.clock.set(new Date(s.clock.now().getTime() + 3 * DAY_MS));
  const fresh = await make(s.store, 900, "fresh");
  return { ...s, before, fresh };
}

describe("items.list unchanged_days", () => {
  it("lists the items unchanged for that many days, the oldest change first, and counts them all", async () => {
    const { d, before, fresh } = await aged();
    const stale = await json<Rows>(d, "/api/v1/items?unchanged_days=2");
    expect(stale.total).toBe(before.total);
    expect(stale.items.map((i) => i.id).sort()).toEqual(before.items.map((i) => i.id).sort());
    expect(stale.items.map((i) => i.updated_at)).toEqual(stale.items.map((i) => i.updated_at).sort());
    expect(stale.items.map((i) => i.id)).not.toContain(fresh.id);
    const all = await json<Rows>(d, "/api/v1/items?unchanged_days=0");
    expect(all.total).toBe(before.total + 1);
    expect(all.items.at(-1)!.id).toBe(fresh.id);
  });

  it("the chat's cut list keeps the oldest rows and the full count, past the page's own row limit", async () => {
    const { d, store, clock, before } = await aged();
    for (let n = 0; n < LIST_LIMIT; n++) await make(store, 1_000 + n, `later ${n}`);
    clock.set(new Date(clock.now().getTime() + 2 * DAY_MS));
    const chat = callFeatureTool((id, input) => callCapability(registryOf(d), d, id, input, new Withholder(d.scanner)), () => clock.now());
    const r = await chat.call({ id: "items.list", input: { unchanged_days: 4 }, fields: ["id"] });
    expect((r.ok && (r.content as { result: Rows }).result)).toMatchObject({ total: before.total });
    const all = await chat.call({ id: "items.list", input: { unchanged_days: 2 }, fields: ["id"] });
    const total = before.total + 1 + LIST_LIMIT;
    expect(all.ok && all.content).toMatchObject({ result: { total }, trimmed: [{ field: "items", shown: CALL_FEATURE_ROWS, total }] });
  });

  it("a value that is no number of days answers 400", async () => {
    const { d } = await aged();
    for (const bad of ["-1", "soon"]) expect((await get(d, `/api/v1/items?unchanged_days=${bad}`)).status).toBe(400);
  });
});
