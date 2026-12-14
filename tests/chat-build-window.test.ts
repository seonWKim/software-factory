import { describe, expect, it } from "vitest";
import type { Ctx } from "../src/controller/units/context.js";
import { writeGateDeps } from "../src/controller/units/commands/held-writes.js";
import { parsePermissionWindow } from "../src/controller/settings/permission-window.setting.js";
import { authorizeWrite, readPermissionMode, type WriteRequest } from "../src/core/authorize.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { SqlFactoryStore } from "../src/impl/store/sql/sql-factory-store.js";
import type { UserId } from "../src/shared/types.js";
import { cleanScanner } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// A timed permission window (design 08-permissions, "Keep going for an hour"): for the chat's own writes, the only ones
// that pass `now`, the stored window reads as `full` until its end, then the stored mode again. A run agent's write
// (the commands unit's writeGateDeps passes no `now`) and a typed command keep the stored mode, in and out of a window.

const OWNER = "local:owner" as UserId;
const WINDOW = { id: "win_1", mode: "full", ends_at: "2026-12-13T10:00:00.000Z" };

async function setup() {
  const { store, clock } = await newStore(new FakeClock("2026-12-13T09:00:00.000Z"));
  const sql = store as SqlFactoryStore;
  await sql.setSettingOverride({ key: "permission_mode", project: "", value: JSON.stringify("ask_all"), actor: OWNER });
  const setWindow = (w: unknown) => sql.setSettingOverride({ key: "permission_window", project: "", value: JSON.stringify(w), actor: OWNER });
  // The chat's gate, as chat.send builds it: the store, the scanner and the injected clock.
  const chat = { store: sql, scanner: cleanScanner, now: () => clock.now() };
  // A run agent's and a typed command's gate: the commands unit's own deps.
  const agent = writeGateDeps({ k: { d: { store: sql, scanner: cleanScanner } } } as unknown as Ctx);
  return { sql, clock, setWindow, chat, agent };
}

const chatWrite = (key: string): WriteRequest => ({
  command: "call write", args: ["tasks.build", "{}"], actor: OWNER, origin: "agent", in_chat_turn: true, chat_tool: "call_write", capability: "tasks.build", reversible: false, key,
});
const agentWrite = (key: string): WriteRequest => ({ command: "merge", args: ["wi_1"], actor: "service:coordinator" as UserId, origin: "agent", in_chat_turn: false, key });

describe("the window the chat's gate reads", () => {
  it("is the window's mode until its end, then the stored mode again", async () => {
    const { sql, clock, setWindow } = await setup();
    expect(await readPermissionMode(sql, clock.now())).toBe("ask_all");
    await setWindow(WINDOW);
    expect(await readPermissionMode(sql, clock.now())).toBe("full");
    clock.advance(60 * 60_000);
    expect(await readPermissionMode(sql, clock.now())).toBe("ask_all");
  });

  it("holds a chat write inside the window too, since tasks.build does not declare without_asking, and after it", async () => {
    const { clock, setWindow, chat } = await setup();
    expect(await authorizeWrite(chat, chatWrite("w0"))).toMatchObject({ outcome: "held", mode: "ask_all" });
    await setWindow(WINDOW);
    expect(await authorizeWrite(chat, chatWrite("w1"))).toMatchObject({ outcome: "held", mode: "full" });
    clock.advance(60 * 60_000);
    expect(await authorizeWrite(chat, chatWrite("w2"))).toMatchObject({ outcome: "held", mode: "ask_all" });
  });

  it("is checked in shape: no extra field, a mode of the list, a real time", () => {
    expect(parsePermissionWindow(null)).toBeNull();
    expect(parsePermissionWindow(WINDOW)).toEqual(WINDOW);
    for (const bad of [{ ...WINDOW, extra: 1 }, { ...WINDOW, mode: "all" }, { ...WINDOW, ends_at: "soon" }, { ...WINDOW, id: "" }, "full"]) {
      expect(() => parsePermissionWindow(bad)).toThrow(/permission_window must be/);
    }
  });
});

describe("outside the chat, a window changes nothing", () => {
  it("a run agent's write is gated by the stored mode, and a write it holds stays held", async () => {
    const { sql, setWindow, agent } = await setup();
    await setWindow(WINDOW);
    expect(await readPermissionMode(sql)).toBe("ask_all");
    const held = await authorizeWrite(agent, agentWrite("coordinator:merge:wi_1"));
    expect(held).toMatchObject({ outcome: "held", mode: "ask_all" });
    // Asked again inside the window, the same write is still the same held write, not run.
    expect(await authorizeWrite(agent, agentWrite("coordinator:merge:wi_1"))).toMatchObject({ outcome: "held", id: (held as { id: string }).id });
  });

  it("a typed command runs as before and records the stored mode", async () => {
    const { setWindow, agent } = await setup();
    await setWindow(WINDOW);
    expect(await authorizeWrite(agent, { command: "merge", args: ["wi_1"], actor: OWNER, origin: "human_command", in_chat_turn: false, key: "t1" }))
      .toMatchObject({ outcome: "run", mode: "ask_all" });
  });
});
