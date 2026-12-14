// chats.remove (src/api/capabilities/chats.ts, design 04-chat-agent "The owner can remove a chat"): what goes, what
// stays, what refuses it, and that nothing brings a removed chat back. Through the server over the SQLite store in
// memory, with a scripted model; no live call.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CHAT_CALL_WRITE, permissionGate } from "../src/core/authorize.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { chatNotifyTarget } from "../src/outbound/targets/chat-notify.js";
import type { LLMProvider } from "../src/shared/llm-provider.js";
import { PERMISSION_MODES } from "../src/shared/stores/permission-mode.js";
import { CHAT_TURN_LOST_MS, FACTORY_THREAD } from "../src/shared/stores/chat.js";
import type { UserId, WorkItemId } from "../src/shared/types.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps, UiPauses } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { type UiSettings, newCsrfToken } from "../src/ui/settings-api.js";
import { silent } from "./helpers/fakes/config.js";
import { issue, newStore, system } from "./helpers/store.js";

const HOST = "127.0.0.1:4310";
const OWNER = "local:owner@example.com" as UserId;
const DAY = "2026-12-13";
const WORD = "tangerine"; // a word of the removed chat only
const turnId = (n: number) => `ct_0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`;

async function setup(user: UserId = OWNER) {
  const clock = new FakeClock(`${DAY}T09:00:00.000Z`);
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  let asked = 0;
  const llm: LLMProvider = { complete: async () => (asked++, { text: "Hello.", stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: 0.01 } }) };
  const pauses: UiPauses = {
    principal: async () => user, authorize: async (u) => (u === OWNER ? { allow: true } : { allow: false, reason: "not the owner" }), csrfToken: newCsrfToken(), log: silent,
  };
  const settings = { ask: { llm, log: silent } } as unknown as UiSettings;
  const commands = { actor: user, source: "config", token: "" };
  const d = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock), pauses, settings, commands } as unknown as PauseDeps;
  const post = async (path: string, body: unknown) => {
    const r = await respond(d, { method: "POST", url: `/api/v1/${path}`, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: pauses.csrfToken, body: JSON.stringify(body) });
    return { status: r.status, value: JSON.parse(r.body) as Record<string, unknown> };
  };
  const get = async (path: string) => JSON.parse((await respond(d, { method: "GET", url: `/api/v1/${path}`, host: HOST })).body) as Record<string, unknown>;
  /** One answered turn with a picture and its spend. */
  const turn = async (session: string, n: number, text: string) => {
    const image = { id: `at_${n}`, name: "a.png", media_type: "image/png" as const, size_bytes: 3, data: "AAAA", created_by: OWNER };
    await store.startChatTurn(turnId(n), session);
    await store.appendChatMessages(session, [{ seq: 0, role: "user", content: text, images: [image] }, { seq: 1, role: "assistant", content: `Yes: ${text}` }], {});
    await store.finishChatTurn(turnId(n), "answered", null, undefined, ["wi_1"]);
    await store.recordChatSpend({ turn_id: turnId(n), session_id: session, day: DAY, cost_usd: 0.25, tokens: 100 });
  };
  const hold = async (n: number) => (await store.holdWrite({ key: `tk_${turnId(n)}`, command: "task add", args: [`buy a ${WORD}`], actor: OWNER, mode: "ask_all" })).write.id;
  /** Every text stored anywhere, so a test finds a word whatever table keeps it. */
  const everything = async () => {
    const tables = await store.db.all("SELECT name FROM sqlite_master WHERE type = 'table'");
    return JSON.stringify(await Promise.all(tables.map((t) => store.db.all(`SELECT * FROM "${String(t.name)}"`))));
  };
  return { store, clock, post, get, turn, hold, everything, asked: () => asked, remove: (session_id: string) => post("chats/remove", { session_id }) };
}

describe("chats.remove", () => {
  it("deletes every word and picture of the chat; what it cost, how its turns ended and the other chats stay", async () => {
    const { store, get, turn, hold, everything, remove } = await setup();
    await turn("cs_a", 1, `Where is my ${WORD}?`);
    await turn("cs_b", 2, "Other chat");
    await hold(1);
    // A turn that stopped short keeps its messages on its own row.
    await store.startChatTurn(turnId(3), "cs_a");
    await store.finishChatTurn(turnId(3), "failed", "too_many_steps", { messages: [{ seq: 2, role: "user", content: `And the second ${WORD}?` }], continues: 0 });
    const spend = await store.listChatSpendBetween(DAY, DAY);
    const other = await store.listChatMessages("cs_b");
    expect(await everything()).toContain(WORD);

    expect(await remove("cs_a")).toEqual({ status: 200, value: { removed: true } });

    expect(await everything()).not.toContain(WORD);
    expect(await store.getChatImage("at_1")).toBeNull();
    expect(await store.listChatSpendBetween(DAY, DAY)).toEqual(spend);
    expect(await store.listChatMessages("cs_b")).toEqual(other);
    expect(other[0]!.images?.[0]?.data).toBe("AAAA");
    expect(await get("chats/recent")).toMatchObject({ total: 1, chats: [{ session_id: "cs_b" }] });
    expect(await get("chat/transcript?session_id=cs_a")).toEqual({ messages: [] });
    // Health's Chat Card still counts its turns, with no title.
    const turns = (await get("chat/turns")).turns as { turn_id: string; status: string; preview: string | null; item_ids: string[] | null }[];
    expect(turns.find((t) => t.turn_id === turnId(1))).toMatchObject({ status: "answered", preview: null, item_ids: ["wi_1"] });
    expect(turns.find((t) => t.turn_id === turnId(3))).toMatchObject({ status: "failed", reason: "too_many_steps", preview: null });
  });

  it("a picture filed with a task from the chat stays on the task", async () => {
    const { store, turn, remove } = await setup();
    await turn("cs_a", 1, "Fix this");
    const item = (await store.createWorkItem(issue(1), system)).item;
    const [copy] = (await store.copyChatImages(item.id as WorkItemId, ["at_1"], OWNER))!;
    await remove("cs_a");
    expect((await store.listAttachments(item.id)).map((a) => [a.id, a.data])).toEqual([[copy!.id, "AAAA"]]);
  });

  it("removing it again changes nothing; an id nothing is stored under is a 404", async () => {
    const { turn, everything, remove } = await setup();
    await turn("cs_a", 1, "Hi");
    await remove("cs_a");
    const after = await everything();
    expect(await remove("cs_a")).toEqual({ status: 200, value: { removed: false } });
    expect((await remove("cs_nope")).status).toBe(404);
    expect(await everything()).toBe(after);
  });

  it("is refused, with nothing deleted, while a turn of the chat runs, for the Factory thread and for anyone but the owner", async () => {
    const { store, turn, everything, remove } = await setup();
    await turn("cs_a", 1, "Hi");
    await turn("cs_b", 2, "Hi");
    await store.startChatTurn(turnId(3), "cs_a");
    await store.appendChatMessages(FACTORY_THREAD, [{ seq: 0, role: "user", content: "Coordinator, go on" }], {});
    const before = await everything();
    const r = await remove("cs_a");
    expect(r).toMatchObject({ status: 409, value: { error: expect.stringContaining("still answering") } });
    expect((await remove(FACTORY_THREAD)).status).toBe(409);
    expect(await everything()).toBe(before);
    // Another chat's running turn does not hold this one back.
    expect((await remove("cs_b")).status).toBe(200);
    await store.finishChatTurn(turnId(3), "answered", null);
    expect((await remove("cs_a")).status).toBe(200);

    const guest = await setup("local:guest@example.com" as UserId);
    await guest.turn("cs_a", 1, "Hi");
    expect((await guest.remove("cs_a")).status).toBe(403);
    expect(await guest.store.listChatMessages("cs_a")).toHaveLength(2);
  });

  it("a turn a restart left running blocks it for an hour only, and stores no word if it ends after all", async () => {
    const { store, clock, turn, everything, remove } = await setup();
    await turn("cs_a", 1, "Hi");
    await store.startChatTurn(turnId(2), "cs_a");
    clock.advance(CHAT_TURN_LOST_MS);
    expect((await remove("cs_a")).status).toBe(409);
    clock.advance(1);
    expect((await remove("cs_a")).status).toBe(200);
    await store.finishChatTurn(turnId(2), "failed", "model_cut_off", { messages: [{ seq: 2, role: "user", content: WORD }], continues: 0 });
    expect(await store.appendChatMessages("cs_a", [{ seq: 0, role: "user", content: WORD }], {})).toBe(false);
    expect(await everything()).not.toContain(WORD);
  });

  it("a message or a Continue sent after the removal is refused and starts no half chat", async () => {
    const { store, post, turn, remove, asked } = await setup();
    await turn("cs_a", 1, "Hi");
    await store.startChatTurn(turnId(2), "cs_a");
    await store.finishChatTurn(turnId(2), "failed", "too_many_steps", { messages: [{ seq: 2, role: "user", content: "More" }], continues: 0 });
    await remove("cs_a");
    for (const extra of [{}, { stream: true }, { replace_last_turn: true }]) {
      expect(await post("chat/send", { session_id: "cs_a", text: "Still there?", ...extra })).toEqual({ status: 409, value: { error: "This chat was removed. Start a new chat." } });
    }
    expect((await post("chat/continue", { turn_id: turnId(2) })).status).toBe(409);
    // A send that passed the check just before the removal: its turn is not started either.
    expect(await store.startChatTurn(turnId(3), "cs_a")).toBe(false);
    expect(asked()).toBe(0);
    expect(await store.listChatMessages("cs_a")).toEqual([]);
    expect((await post("chat/send", { text: "Hello" })).value).toMatchObject({ outcome: "answered" });
  });

  it("a write still waiting for Confirm is cancelled; another chat's waits on, and one whose Confirm was pressed still runs", async () => {
    const { store, post, turn, hold, remove } = await setup();
    for (const n of [1, 2, 3]) await turn(n === 3 ? "cs_b" : "cs_a", n, "Hi");
    const [waiting, pressed, other] = [await hold(1), await hold(2), await hold(3)];
    expect((await post("chat/held", { id: pressed, answer: "confirm" })).status).toBe(200);
    await remove("cs_a");
    expect(await store.getHeldWrite(waiting)).toMatchObject({ status: "refused", args: [] });
    expect((await post("chat/held", { id: waiting, answer: "confirm" })).status).toBe(409);
    expect(await store.getHeldWrite(pressed)).toMatchObject({ status: "pending", args: [`buy a ${WORD}`] });
    expect(await store.getHeldWrite(other)).toMatchObject({ status: "pending", args: [`buy a ${WORD}`] });
  });

  it("a chat turn never runs it without the owner's Confirm, in any permission mode", () => {
    for (const mode of PERMISSION_MODES) {
      const ask = { mode, reversible: false, origin: "agent" as const, in_chat_turn: true, capability: "chats.remove" };
      expect(permissionGate({ ...ask, command: CHAT_CALL_WRITE.command, chat_tool: CHAT_CALL_WRITE.tool })).toEqual({ outcome: "hold" });
    }
  });

  it("a Needs-you notice on its way to a chat removed meanwhile fails, so it is sent again, not lost", async () => {
    const { store, turn, remove } = await setup();
    await turn("cs_a", 1, "Hi");
    const poster = { listChatSessions: async () => [{ session_id: "cs_a" }], appendChatMessages: store.appendChatMessages.bind(store) };
    await remove("cs_a");
    await expect(chatNotifyTarget(poster as never).deliverBatch!([{ args: { title: "A plan" } }] as never)).rejects.toThrow("removed");
  });

  it("factory remove-chat is a command whose code calls only chats.remove", async () => {
    const { loadCommands } = await import("../src/cli/index.js");
    expect((await loadCommands()).has("remove-chat")).toBe(true);
    const src = readFileSync(join(import.meta.dirname, "..", "src", "cli", "handlers", "remove-chat", "remove-chat.command.ts"), "utf8");
    expect([...new Set(src.match(/"[a-z_]+\.[a-z_]+"/g))]).toEqual(['"chats.remove"']);
  });
});
