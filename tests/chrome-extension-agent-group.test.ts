// The agent tab group (design 05-computer-use): tabs used during an active desktop run are grouped with a fixed title and
// colour, ungrouped at the end and once ends_at passes; the state lives in chrome.storage.local; unpaired reads nothing.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = join(import.meta.dirname, "..", "extension", "chrome");
type Deps = { chrome: unknown; fetch: (url: string, init: { body: string }) => Promise<{ status: number; json(): Promise<unknown> }>; now: () => Date };
const group = (await import(pathToFileURL(join(DIR, "agent-group.js")).href)) as {
  GROUP_TITLE: string; GROUP_COLOR: string;
  applyActive(d: Deps, a: { since: string; ends_at: string } | null): Promise<boolean>;
  onTab(d: Deps, id: number): Promise<boolean>;
  expire(d: Deps): Promise<boolean>;
};
const sync = (await import(pathToFileURL(join(DIR, "sync.js")).href)) as {
  pollAgentActive(d: Deps): Promise<void>;
  onAlarm(d: Deps, a: { name: string }): Promise<void>;
};

const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const RUN = { since: new Date(T0).toISOString(), ends_at: new Date(T0 + 60_000).toISOString() };

/** A fake chrome with tabs, one tab group and local storage; `clock` is the extension's now. */
function fakes(answer: unknown = { agent_active: RUN }) {
  const store = new Map<string, unknown>();
  const open = new Set([1, 2, 3]);
  const groupOf = new Map<number, number>();
  const groups = new Map<number, { title?: string; color?: string }>();
  const state = { clock: T0, reads: 0, down: false };
  const chrome = {
    storage: { local: {
      get: async (keys: string[]) => Object.fromEntries(keys.filter((k) => store.has(k)).map((k) => [k, structuredClone(store.get(k))])),
      set: async (v: Record<string, unknown>) => { for (const [k, x] of Object.entries(v)) store.set(k, structuredClone(x)); },
    } },
    tabs: {
      get: async (id: number) => { if (!open.has(id)) throw new Error("No tab"); return { id }; },
      group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
        const g = groupId ?? 100 + groups.size;
        if (groupId !== undefined && !groups.has(groupId)) throw new Error("No group");
        groups.set(g, groups.get(g) ?? {});
        for (const id of tabIds) groupOf.set(id, g);
        return g;
      },
      ungroup: async (ids: number[]) => { for (const id of ids) groupOf.delete(id); },
    },
    tabGroups: { update: async (g: number, p: { title: string; color: string }) => { groups.set(g, p); } },
    alarms: { get: async () => undefined, create: async () => undefined },
    action: { setBadgeText: async () => undefined },
  };
  const fetch = async (url: string, init: { body: string }) => {
    if (state.down) throw new TypeError("Failed to fetch");
    state.reads++;
    expect(url.endsWith("/api/v1/computer/agent-active")).toBe(true);
    expect(JSON.parse(init.body)).toEqual({ token: "tok" });
    return { status: 200, json: async () => answer };
  };
  const deps: Deps = { chrome, fetch, now: () => new Date(state.clock) };
  return { deps, store, open, groupOf, groups, state };
}

describe("the agent tab group", () => {
  it("groups the tabs created or focused during an active run with the fixed title and colour, one group", async () => {
    const f = fakes();
    await group.applyActive(f.deps, RUN);
    expect(await group.onTab(f.deps, 1)).toBe(true);
    expect(await group.onTab(f.deps, 2)).toBe(true);
    expect(f.groupOf.get(1)).toBe(f.groupOf.get(2));
    expect([...f.groups.values()]).toEqual([{ title: group.GROUP_TITLE, color: group.GROUP_COLOR }]);
    expect([group.GROUP_TITLE, group.GROUP_COLOR]).toEqual(["Gongbang", "blue"]);
  });

  it("groups nothing while no run is active", async () => {
    const f = fakes();
    expect(await group.onTab(f.deps, 1)).toBe(false);
    expect(f.groupOf.size).toBe(0);
  });

  it("ungroups the tabs still open at the end, and the closed tab is skipped", async () => {
    const f = fakes();
    await group.applyActive(f.deps, RUN);
    await group.onTab(f.deps, 1);
    await group.onTab(f.deps, 2);
    f.open.delete(2);
    f.groupOf.delete(2);
    await group.applyActive(f.deps, null);
    expect(f.groupOf.size).toBe(0);
    expect(await group.onTab(f.deps, 3)).toBe(false);
  });

  it("ungroups after ends_at on the next tab event or poll, even with no answer", async () => {
    const f = fakes();
    await group.applyActive(f.deps, RUN);
    await group.onTab(f.deps, 1);
    f.state.clock = T0 + 61_000;
    expect(await group.onTab(f.deps, 3)).toBe(false);
    expect(f.groupOf.size).toBe(0);

    await group.applyActive(f.deps, RUN);
    f.state.clock = T0 + 1_000;
    await group.onTab(f.deps, 1);
    f.state.clock = T0 + 120_000;
    expect(await group.expire(f.deps)).toBe(false);
    expect(f.groupOf.size).toBe(0);
  });

  it("keeps the group and tab ids in chrome.storage.local: a restarted extension still ungroups at the end", async () => {
    const f = fakes();
    await group.applyActive(f.deps, RUN);
    await group.onTab(f.deps, 1);
    expect(f.store.get("agent_group")).toMatchObject({ ends_at: RUN.ends_at, tab_ids: [1] });
    // A fresh module state is the same as the worker restarting: only the storage carries over.
    await group.applyActive(f.deps, null);
    expect(f.groupOf.size).toBe(0);
    expect(f.store.get("agent_group")).toMatchObject({ ends_at: null, tab_ids: [] });
  });

  it("starts a new group when the stored one is gone", async () => {
    const f = fakes();
    await group.applyActive(f.deps, RUN);
    await group.onTab(f.deps, 1);
    f.groups.clear();
    expect(await group.onTab(f.deps, 2)).toBe(true);
    expect(f.groupOf.get(2)).toBeDefined();
  });

  it("reads the answer on its alarm only when paired, and applies it", async () => {
    const f = fakes();
    await sync.pollAgentActive(f.deps);
    expect(f.state.reads).toBe(0);
    await (f.deps.chrome as { storage: { local: { set(v: object): Promise<void> } } }).storage.local.set({ token: "tok" });
    await sync.onAlarm(f.deps, { name: "agent-active" });
    expect(f.state.reads).toBe(1);
    expect(await group.onTab(f.deps, 1)).toBe(true);
    f.state.down = true;
    f.state.clock = T0 + 90_000;
    await sync.pollAgentActive(f.deps);
    expect(f.groupOf.size).toBe(0);
  });
});
