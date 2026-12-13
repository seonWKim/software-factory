// chats.recent (src/api/capabilities/chats.ts, design 04-chat-agent): the owner's chats, one row per session, newest
// first, with a total. Read through the server (respond), so the registry's schemas and Withholder apply, over the
// SQLite store in memory; no model call.

import { describe, expect, it } from "vitest";
import { CHATS_LIMIT, CHATS_MAX } from "../src/api/capabilities/chats.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import { PatternEgressScanner } from "../src/impl/egress/pattern-egress-scanner.js";
import { chatNotifyTarget } from "../src/outbound/targets/chat-notify.js";
import type { ActionRow } from "../src/outbound/intents.js";
import { CHECK_SESSION_PREFIX, FACTORY_THREAD } from "../src/shared/stores/chat.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { PauseDeps } from "../src/ui/pause-api.js";
import { respond } from "../src/ui/server.js";
import { newStore } from "./helpers/store.js";

const SECRET = `ghp_${"Ab3".repeat(12)}`;

interface Recent { chats: { session_id: string; preview: string | null; last_at: string }[]; total: number }

async function setup() {
  const clock = new FakeClock("2026-11-26T09:00:00.000Z");
  const { store } = await newStore(clock);
  const d = { store, scanner: new PatternEgressScanner(async () => []), clock, lease_ms: 300_000, health: new HealthMonitor(async () => [], clock) } as unknown as PauseDeps;
  const recent = async (query = "") => {
    const r = await respond(d, { method: "GET", url: `/api/v1/chats/recent${query}`, host: "127.0.0.1:4310" });
    expect(r.status).toBe(200);
    return JSON.parse(r.body) as Recent;
  };
  /** One answered turn, a minute after the last one. */
  const turn = async (session: string, text: string, images = false) => {
    clock.advance(60_000);
    const image = { id: `at_${session}`, name: "a.png", media_type: "image/png" as const, size_bytes: 1, data: "AA==", created_by: "anonymous" as never };
    await store.appendChatMessages(session, [{ seq: 0, role: "user", content: text, ...(images && { images: [image] }) }, { seq: 1, role: "assistant", content: "Fine." }], {});
  };
  return { store, clock, recent, turn };
}

const ids = (r: Recent) => r.chats.map((c) => c.session_id);

describe("chats.recent", () => {
  it("lists each chat once by its first question, the one the owner wrote in last first", async () => {
    const { recent, turn } = await setup();
    await turn("cs_a", "About item: “X”, state Running, stage implement.\n\nWhat is\nthis?");
    await turn("cs_b", "Second chat");
    await turn("cs_a", "And later?");
    expect(await recent()).toEqual({
      chats: [
        { session_id: "cs_a", preview: "What is this?", last_at: "2026-11-26T09:03:00.000Z" },
        { session_id: "cs_b", preview: "Second chat", last_at: "2026-11-26T09:02:00.000Z" },
      ],
      total: 2,
    });
  });

  it("gives at most limit rows (20 by default, held to 1 to 100) while total counts every chat", async () => {
    const { recent, turn } = await setup();
    for (let i = 0; i < CHATS_MAX + 1; i++) await turn(`cs_${i}`, `Chat ${i}`);
    const total = CHATS_MAX + 1;
    const some = await recent("?limit=2");
    expect(ids(some)).toEqual([`cs_${CHATS_MAX}`, `cs_${CHATS_MAX - 1}`]);
    expect(some.total).toBe(total);
    for (const [query, rows] of [["", CHATS_LIMIT], ["?limit=0", 1], ["?limit=-3", 1], ["?limit=9999", CHATS_MAX]] as const) {
      const r = await recent(query);
      expect([query, r.chats.length, r.total]).toEqual([query, rows, total]);
    }
  });

  it("lists and counts no chat without words, no Factory thread and no automated check's chat", async () => {
    const { recent, turn } = await setup();
    await turn("cs_mine", "Mine");
    await turn("cs_image", "", true);
    await turn("cs_blank", " \n\t ", true);
    await turn(FACTORY_THREAD, "Coordinator, approve the safe plans");
    await turn(`${CHECK_SESSION_PREFIX}1`, "How's it going?");
    const r = await recent();
    expect(ids(r)).toEqual(["cs_mine"]);
    expect(r.total).toBe(1);
  });

  it("a notice the factory adds to a chat neither moves it nor changes its title or time", async () => {
    const { store, clock, recent, turn } = await setup();
    await turn("cs_old", "Old chat");
    await turn("cs_new", "New chat");
    const before = await recent();
    clock.advance(86_400_000);
    await store.appendChatMessages("cs_old", [{ seq: 0, role: "assistant", content: "Needs you: A plan" }], {});
    expect((await store.listChatMessages("cs_old")).at(-1)?.content).toContain("Needs you: A plan");
    expect(await recent()).toEqual(before);
  });

  it("a Needs-you notice goes to the owner's newest chat, never to a newer hidden check chat", async () => {
    const { store, turn } = await setup();
    await turn("cs_mine", "Mine");
    await turn(`${CHECK_SESSION_PREFIX}1`, "How's it going?");
    await store.startChatTurn("ct_1", "cs_mine");
    await store.startChatTurn("ct_2", `${CHECK_SESSION_PREFIX}1`);
    const row = { args: { title: "A plan", work_item_id: "wi_1" } } as unknown as ActionRow;
    await chatNotifyTarget(store).deliverBatch!([row] as never);
    expect((await store.listChatMessages("cs_mine")).at(-1)?.content).toContain("Needs you: A plan");
    expect(JSON.stringify(await store.listChatMessages(`${CHECK_SESSION_PREFIX}1`))).not.toContain("Needs you");
  });

  it("scans a title whole before it is cut, so no part of a secret at the cut shows", async () => {
    const { recent, turn } = await setup();
    await turn("cs_s", `${"x".repeat(100)} ${SECRET}`);
    const title = (await recent()).chats[0]!.preview!;
    expect(title).toMatch(/^\[withheld: /);
    expect(title).not.toContain("ghp_");
  });
});
