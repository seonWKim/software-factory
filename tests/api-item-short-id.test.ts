// An item read named by its short ID (design 04-chat-status): every GET capability of one item takes the ID the owner
// sees, as `factory task show` does. Called in process, as the chat's call_feature calls them.

import { describe, expect, it } from "vitest";
import { registryOf } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { shortItemId } from "../src/core/local-cli.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { seeded } from "./ui-api-fixtures.js";

const call = (d: ServerDeps, id: string, input: object) => callCapability(registryOf(d), d, id, input, new Withholder(d.scanner));

describe("an item read by its short ID", () => {
  it("items.plan, items.get and chat.decision answer as by the full ID, with wi_ or without", async () => {
    const { d, items } = await seeded();
    const id = items.approve.id, short = shortItemId(id);
    expect(short).toHaveLength(8);
    for (const [read, field] of [["items.plan", "id"], ["items.get", "id"], ["chat.decision", "item"]] as const) {
      const full = await call(d, read, { [field]: id });
      expect(full.status).toBe(200);
      expect(await call(d, read, { [field]: short })).toEqual(full);
      expect(await call(d, read, { [field]: `wi_${short}` })).toEqual(full);
    }
  });

  it("the Changes tab's read finds the item too: its 404 is for no branch, not for the ID", async () => {
    const { d, items } = await seeded();
    const id = items.approve.id;
    expect(await call(d, "items.changes", { id: shortItemId(id) })).toEqual(await call(d, "items.changes", { id }));
  });

  it("a short ID of two items is refused with both listed; one of no item is the read's own 404", async () => {
    const { d, items } = await seeded();
    const ids = [items.approve.id, `${items.approve.id.slice(0, 12)}${"0".repeat(23)}`];
    const twice = { ...d, store: Object.assign(Object.create(d.store) as typeof d.store, { findWorkItemIds: async () => ids }) };
    const r = await call(twice, "items.plan", { id: shortItemId(ids[0]!) });
    expect(r.status).toBe(400);
    for (const id of ids) expect((r.value as { error: string }).error).toContain(id);
    expect(await call(d, "items.plan", { id: "00000000" })).toEqual({ status: 404, value: { error: "Not found." } });
  });
});
