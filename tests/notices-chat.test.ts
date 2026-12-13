import { describe, expect, it } from "vitest";
import type { SourceRef } from "../src/shared/types.js";
import { NotificationsUnit } from "../src/controller/units/notifications/notifications.unit.js";
import { aggregate } from "../src/outbound/aggregator/aggregator.js";
import { policyFor } from "../src/outbound/aggregator/batching.js";
import { Outbound, buildTargets, recordAction, type NewAction } from "../src/outbound/index.js";
import { chatLine } from "../src/outbound/targets/chat-notify.js";
import { noticeCommand } from "../src/impl/source/slack-notice-replies.js";
import { parseChatCommand } from "../src/shared/command-table.js";
import { NOTICE_KINDS } from "../src/shared/stores/notifications.js";
import { tickAt } from "../src/shared/ticks/tick-generator.js";
import { cleanScanner, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

// Design 09-notifications: a new Needs-you notice also posts one line in the owner's newest chat session, once.

const T0 = Date.parse("2026-12-13T03:00:00.000Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const CHAT: SourceRef = { type: "chat", id: "notify", link: "" };
type Db = Parameters<typeof recordAction>[0];

const unit = new NotificationsUnit({ k: { sources: [] } } as never);

/** The chat intents `decide` writes for one waiting item; `quiet_hours` holds it when it covers the tick. */
function decided(quiet_hours = "", reason = "spec_pending") {
  const item = { id: "wi_a", stage: "READY", blocked_on: "human", blocked_reason: reason, close_reason: null, title: "Approve\nthe plan", source: { type: "local", id: "x", link: "" } };
  const changes = [{ id: "sc_1", changes: { blocked_on: { from: "none", to: "human" } } }];
  const l = {
    waiting: [{ item, changes }], closed: [], items: new Map([["wi_a", item]]), stored: [],
    settings: { notice_kinds: [...NOTICE_KINDS], quiet_hours }, channels: [],
  };
  return unit.decide(l as never, tickAt("poll", 1, T0)).writes.flatMap((w) => (w.kind === "intent" ? [w.action] : []));
}

async function queue(db: Db, a: NewAction, at: number) {
  await recordAction(db, a, iso(at));
  const { seq } = ((await db.all("SELECT MAX(seq) AS seq FROM outbound_actions")) as { seq: number }[])[0]!;
  await db.transaction((tx) => aggregate(tx, { commit_id: `c${seq}`, commit_count: 1, destination: "chat:notify", intent_ids: [`act_${seq}`], reply: false }, policyFor({}, "chat:notify"), null, iso(at)));
}

describe("Needs you in the chat", () => {
  it("decide adds one chat intent keyed per notice, and none for a notice quiet hours hold", () => {
    const [intent] = decided();
    expect(intent).toMatchObject({ action: "notify", target: CHAT, key: "notify:wi_a:sc_1:chat", args: { kind: "needs_you", work_item_id: "wi_a" } });
    // A window that covers the whole day but one minute, across midnight in any time zone the tick falls in.
    expect(decided("00:01-00:00")).toEqual([]);
  });

  it("the line names the title on one line, the reason and the link to the chat card", () => {
    const [intent] = decided();
    const line = chatLine({ ...intent!, seq: 1 } as never);
    expect(line).toContain("Approve the plan");
    expect(line).toContain("(/app/chat?item=wi_a)");
    expect(line).not.toContain("\n");
  });

  /** The store as the chat target sees it: `waiting` holds the items still blocked on the owner. */
  async function chatWith(waiting: Set<string>) {
    const { store } = await newStore();
    await store.startChatTurn("t1", "cs_new");
    await store.appendChatMessages("cs_new", [{ seq: 1, role: "user", content: "hi" }]);
    const chat = Object.assign(Object.create(store), { getWorkItem: async (id: string) => (waiting.has(id) ? { blocked_on: "human" } : { blocked_on: "none" }) });
    const o = new Outbound({
      db: store.db as never, store, targets: buildTargets({ byType: new Map(), forge: null, repo: "/repo", chat }), scanner: cleanScanner, log: silent,
      bus: { publish: async () => {} } as never,
      config: () => ({ lease_ms: 60_000, retry_base_ms: 10_000, retry_max_ms: 600_000, project_key: "p" }),
      canSend: () => true, kinds: () => ["chat"], fenceFor: () => null, fenceRefused: async () => {},
    });
    const said = async () => (await store.listChatMessages("cs_new")).filter((m) => m.role === "assistant");
    return { store, o, said };
  }

  it("posts one assistant message in the newest chat session, and a second pass adds nothing", async () => {
    const { store, o, said: saidIn } = await chatWith(new Set(["wi_a"]));
    const [intent] = decided();
    await queue(store.db, intent!, 0);
    await o.flush(tickAt("outbound-flush", 250, T0 + 61_000));
    await recordAction(store.db, intent!, iso(1_000));
    await o.flush(tickAt("outbound-flush", 250, T0 + 125_000));
    const said = await saidIn();
    expect(said).toHaveLength(1);
    expect(said[0]!.content).toContain("/app/chat?item=wi_a");
  });

  it("an item decided between the queueing and the posting gives no chat message", async () => {
    const { store, o, said } = await chatWith(new Set());
    await queue(store.db, decided()[0]!, 0);
    await o.flush(tickAt("outbound-flush", 250, T0 + 61_000));
    expect(await said()).toHaveLength(0);
  });

  it("a notice about two items, one decided meanwhile, names only the other", async () => {
    const { store, o, said } = await chatWith(new Set(["wi_b"]));
    const [a] = decided();
    await queue(store.db, a!, 0);
    await queue(store.db, { ...a!, work_item_id: "wi_b", key: "notify:wi_b:sc_2:chat", args: { ...a!.args, work_item_id: "wi_b" } }, 0);
    await o.flush(tickAt("outbound-flush", 250, T0 + 61_000));
    const [m] = await said();
    expect(m!.content).toContain("item=wi_b");
    expect(m!.content).not.toContain("item=wi_a");
  });

  it("a Slack reply and the chat card run the same item command", () => {
    expect(noticeCommand("approve")).toEqual(parseChatCommand("/approve"));
  });
});
