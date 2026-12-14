import { describe, expect, it } from "vitest";
import { Router, type ControllerUnits } from "../src/controller/index.js";
import { Kernel } from "../src/controller/units/kernel.js";
import autoWindowUnit from "../src/controller/units/auto-window/auto-window.unit.js";
import { FACTORY_THREAD } from "../src/shared/stores/chat.js";
import type { ControllerDeps } from "../src/core/controller-deps.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import type { UserId } from "../src/shared/types.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// The auto-window unit (design 08-permissions, "Keep going for an hour"): on the poll tick, an ended chat window gets one
// report in the Factory thread, keyed by the window's ID, and is cleared; a redelivery of the same ID posts nothing more.

const OWNER = "local:owner" as UserId;
const WINDOW = { id: "win_1", mode: "full", ends_at: "2026-12-13T10:00:00.000Z" };

async function setup() {
  const { store, clock } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
  const sql = store as SqlFactoryStore;
  const setWindow = (w: unknown) => sql.setSettingOverride({ key: "permission_window", project: "", value: JSON.stringify(w), actor: OWNER });
  const none = async () => { throw new Error("no message is written"); };
  const deps = { store, clock, config, scanner: cleanScanner, log: silent, auth: {}, settings: { values: () => ({}) }, sources: [] } as unknown as ControllerDeps;
  const k = new Kernel(deps, { record: none, announce: none, emit: none, actions: none, byKey: none }, { beforeMerge: none });
  const router = new Router([autoWindowUnit] as unknown as ControllerUnits, k, {
    kinds: [], messages: [], guard: async (_w, fn) => fn(), reader: k.reader, commit: (d) => k.commit(d), now: () => tickAt("event", 1, clock.now().getTime()),
  });
  const poll = () => router.step("auto window", tickAt("poll", 1, clock.now().getTime()));
  const thread = async () => (await sql.listChatMessages(FACTORY_THREAD)).map((m) => m.content);
  const windows = async () => (await sql.listSettingOverrides()).filter((o) => o.key === "permission_window");
  return { clock, setWindow, poll, thread, windows };
}

describe("the auto-window unit", () => {
  it("posts nothing before the end, then one report that names the chat, and clears the window", async () => {
    const { clock, setWindow, poll, thread, windows } = await setup();
    await setWindow(WINDOW);
    await poll();
    expect(await thread()).toEqual([]);
    expect(await windows()).not.toEqual([]);
    clock.advance(60 * 60_000);
    await poll();
    await poll();
    expect(await thread()).toEqual([expect.stringContaining("[report] [window win_1]")]);
    expect((await thread())[0]).toContain("this chat");
    expect(await windows()).toEqual([]);
  });

  it("posts nothing more when the same window is delivered again, and a newer window stays", async () => {
    const { clock, setWindow, poll, thread, windows } = await setup();
    clock.advance(2 * 60 * 60_000);
    await setWindow(WINDOW);
    await poll();
    const first = await thread();
    expect(first).toEqual([expect.stringContaining("[window win_1]")]);
    await setWindow(WINDOW);
    await poll();
    expect(await thread()).toEqual(first);
    const later = { id: "win_2", mode: "full", ends_at: "2026-12-13T12:00:00.000Z" };
    await setWindow(later);
    await poll();
    expect((await windows()).map((o) => JSON.parse(o.value))).toEqual([later]);
    expect(await thread()).toEqual(first);
  });
});
