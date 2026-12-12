import { describe, expect, it } from "vitest";
import { Router, type ControllerUnits } from "../src/controller/index.js";
import { Kernel } from "../src/controller/units/kernel.js";
import autoWindowUnit from "../src/controller/units/auto-window/auto-window.unit.js";
import { parsePermissionWindow } from "../src/controller/settings/permission-window.setting.js";
import { FACTORY_THREAD } from "../src/core/chat-agent.js";
import { authorizeWrite, readPermissionMode } from "../src/core/authorize.js";
import type { ControllerDeps } from "../src/core/controller-deps.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import type { UserId } from "../src/shared/types.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// A timed permission window (design 08-permissions, "Keep going for an hour"): the stored window reads as `full` until
// its end, then the stored mode again; the auto-window unit posts one report in the Factory thread and clears it.

const OWNER = "local:owner" as UserId;
const START = "2026-12-13T09:00:00.000Z";
const END = "2026-12-13T10:00:00.000Z";
const WINDOW = { id: "win_1", mode: "full", ends_at: END };

async function setup() {
  const { store, clock } = await newStore(new FakeClock(START));
  const sql = store as SqlFactoryStore;
  await sql.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify("ask_all"), actor: OWNER });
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
  return { sql, clock, setWindow, poll, thread, windows };
}

describe("the window the gate reads", () => {
  it("is the window's mode until its end, then the stored mode again", async () => {
    const { sql, clock, setWindow } = await setup();
    expect(await readPermissionMode(sql, clock.now())).toBe("ask_all");
    await setWindow(WINDOW);
    expect(await readPermissionMode(sql, clock.now())).toBe("full");
    clock.advance(60 * 60_000);
    expect(await readPermissionMode(sql, clock.now())).toBe("ask_all");
  });

  it("runs a held-by-default write inside the window and holds it after", async () => {
    const { sql, clock, setWindow } = await setup();
    await setWindow(WINDOW);
    const write = (key: string) => authorizeWrite({ store: sql, scanner: cleanScanner, now: () => clock.now() }, {
      command: "call write", args: ["tasks.build", "{}"], actor: OWNER, origin: "agent", in_chat_turn: true, chat_tool: "call_write", capability: "tasks.build", reversible: false, key,
    });
    expect(await write("w1")).toMatchObject({ outcome: "run", mode: "full" });
    clock.advance(60 * 60_000);
    expect(await write("w2")).toMatchObject({ outcome: "held", mode: "ask_all" });
  });

  it("is checked in shape: no extra field, a mode of the list, a real time", () => {
    expect(parsePermissionWindow(null)).toBeNull();
    expect(parsePermissionWindow(WINDOW)).toEqual(WINDOW);
    for (const bad of [{ ...WINDOW, extra: 1 }, { ...WINDOW, mode: "all" }, { ...WINDOW, ends_at: "soon" }, { ...WINDOW, id: "" }, "full"]) {
      expect(() => parsePermissionWindow(bad)).toThrow(/permission_window must be/);
    }
  });
});

describe("the auto-window unit", () => {
  it("posts nothing before the end, then one report once, and clears the window", async () => {
    const { clock, setWindow, poll, thread, windows } = await setup();
    await setWindow(WINDOW);
    await poll();
    expect(await thread()).toEqual([]);
    expect(await windows()).toHaveLength(1);
    clock.advance(60 * 60_000);
    await poll();
    await poll();
    expect(await thread()).toEqual([expect.stringContaining("[report] [window win_1]")]);
    expect(await windows()).toEqual([]);
  });

  it("posts nothing more when the same window is delivered again, and a newer window stays", async () => {
    const { clock, setWindow, poll, thread, windows } = await setup();
    clock.advance(2 * 60 * 60_000);
    await setWindow(WINDOW);
    await poll();
    await setWindow(WINDOW);
    await poll();
    expect(await thread()).toHaveLength(1);
    const later = { id: "win_2", mode: "full", ends_at: "2026-12-13T12:00:00.000Z" };
    await setWindow(later);
    await poll();
    expect(await windows()).toHaveLength(1);
    expect(await thread()).toHaveLength(1);
  });
});
