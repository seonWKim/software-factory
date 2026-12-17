// A Needs-you decision in the chat (design 04-chat-commands, 09-dashboard-chat): chat.decision reads the decision of
// the item the chat is opened on, chat.command sends a button, a reply (sentence) or a proposal's Confirm all and
// Cancel through the item commands route's own path (itemCommandSend), and chat.mode reads the stored
// permission_mode. Through respond() with the store, a FakeSource and a scripted model; no live model call.

import { describe, expect, it } from "vitest";
import { decisionOf } from "../src/api/capabilities/chat-items.js";
import { withoutButtonClaims } from "../src/core/chat-reply-words.js";
import { CHAT_SYSTEM } from "../src/core/chat-system.js";
import { OwnerAuth } from "../src/core/authorize.js";
import type { UserId, WorkItem, WorkItemPatch } from "../src/shared/types.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import { HealthMonitor } from "../src/ui/health.js";
import type { UiPauses } from "../src/ui/pause-api.js";
import { type PauseDeps, respond } from "../src/ui/server.js";
import { newCsrfToken } from "../src/ui/settings-api.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { classifierAnswer } from "./helpers/classifier.js";
import { cleanScanner, config, issueRef, silent } from "./helpers/fakes/config.js";
import { FakeSource } from "./helpers/fakes/source.js";
import { PROJECT_KEY, newStore } from "./helpers/store.js";
// TS6142: tsconfig.test.json has no JSX, so this .tsx view stays untyped here; web/tsconfig.json checks it.
// @ts-expect-error -- see above
import { resultOf } from "../web/src/views/chat-decision.js";

const HOST = "127.0.0.1:4310";
const TOKEN = newCsrfToken();
const OWNER = "local:owner@example.com" as UserId;
const SPEC_PENDING: WorkItemPatch = { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" };

/** Proposes `/approve ship it` on the first open item for any message; counts its calls. */
class ApproveLLM implements LLMProvider {
  calls = 0;
  async complete(req: LLMRequest): Promise<LLMResponse> {
    const label = classifierAnswer(req);
    if (label) return label;
    this.calls++;
    const id = /"id":"([^"]+)"/.exec(req.messages[0]!.content)?.[1] ?? "";
    const parsed = { kind: "commands", entries: [{ item: id, command: "approve", args: "ship it" }] };
    return { text: JSON.stringify(parsed), parsed, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } };
  }
}

async function setup() {
  const { store, clock } = await newStore();
  const source = new FakeSource();
  const llm = new ApproveLLM();
  const controller = new ControllerRole({ store, source, auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner, llm });
  await store.claimOwner(OWNER);
  const system = { kind: "system" as const, id: "system:test" };
  const itemIn = async (patch: WorkItemPatch, n: number): Promise<WorkItem> => {
    const { item } = await store.createWorkItem({ source: issueRef(n), requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [] }, system);
    const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { ...patch, tier: 2 } });
    if (!r.ok) throw new Error("setup");
    return r.item;
  };
  const pauses: UiPauses = { principal: async () => OWNER, authorize: async () => ({ allow: true }), csrfToken: TOKEN, log: silent };
  const d: PauseDeps = {
    store, scanner: cleanScanner, clock, lease_ms: 60_000, health: new HealthMonitor(async () => [], clock), pauses,
    commands: { actor: OWNER, source: "environment", token: TOKEN },
  };
  const post = (url: string, body: unknown) =>
    respond(d, { method: "POST", url, host: HOST, origin: `http://${HOST}`, contentType: "application/json", csrfToken: TOKEN, body: JSON.stringify(body) });
  const get = async (url: string) => {
    const r = await respond(d, { method: "GET", url, host: HOST });
    return { status: r.status, value: JSON.parse(r.body) as Record<string, unknown> };
  };
  const chat = (item: WorkItem, body: Record<string, unknown>) => post("/api/v1/chat/command", { item: item.id, ...body });
  const decision = async (item: WorkItem) => (await get(`/api/v1/chat/decision?item=${encodeURIComponent(item.id)}`)).value as {
    waiting: boolean; why: { reason_code: string }; commands: { name: string; allowed: boolean }[]; proposals: { id: string; lines: string[] }[];
    advice: string | null; main_action: string | null; failure: string | null;
  };
  /** What an item's state and history look like, minus ids and times. */
  const shape = async (it: WorkItem) => ({
    item: await store.getWorkItem(it.id).then((x) => ({ stage: x!.stage, blocked_on: x!.blocked_on, blocked_reason: x!.blocked_reason })),
    changes: (await store.listStateChanges(it.id)).slice(2).map((c) => ({ reason: c.reason, actor: c.actor, changes: c.changes })),
    runs: (await store.listRuns(it.id)).map((r) => ({ kind: r.kind, status: r.status })),
  });
  return { d, store, clock, source, llm, controller, itemIn, post, get, chat, decision, shape };
}

describe("chat.decision", () => {
  it("shows a spec waiting for approval as a decision: the owner is next, its why and its commands with Approve allowed", async () => {
    const h = await setup();
    const it = await h.itemIn(SPEC_PENDING, 1);
    const d = await h.decision(it);
    expect(d.waiting).toBe(true);
    expect(d.why.reason_code).toBe("spec_pending");
    expect(d.commands.find((c) => c.name === "approve")).toMatchObject({ allowed: true });
    expect(d.proposals).toEqual([]);
    expect(d).toMatchObject({ advice: "approve_plan", main_action: "approve", failure: null });
  });

  it("names the advice and the main button's command, the same as the item's own answer", async () => {
    const h = await setup();
    const hold = { stage: "RUNNING", blocked_on: "human" } as const;
    const of = async (it: WorkItem) => {
      const { advice, main_action, failure } = await h.decision(it);
      expect((await h.get(`/api/v1/items/${encodeURIComponent(it.id)}`)).value.decision).toEqual({ advice, main_action, failure });
      return [advice, main_action, failure];
    };
    const failed = async (n: number, error_code: string, detail: string) => {
      const it = await h.itemIn({ stage: "RUNNING" }, n);
      const { run: queued } = await h.store.enqueueRun({ work_item_id: it.id, kind: "implement", idempotency_key: `k${n}` });
      const run = (await claimRequested(h.store, h.clock, queued, "w"))!;
      await h.store.completeRun(run.id, run.lease!.token, { status: "failed", error_code, detail, infra: false });
      const now = (await h.store.getWorkItem(it.id))!;
      await h.store.transition({ id: it.id, expected_version: now.version, actor: { kind: "system", id: "system:test" }, reason: "hold", patch: { ...hold, blocked_reason: "recurring_failure" } });
      return it;
    };
    expect(await of(await h.itemIn({ ...hold, blocked_reason: "rule_of_two" }, 11))).toEqual(["start_run", "approve", null]);
    // A live run's timeout is stored as agent_failed, its own code at the start of the detail.
    expect(await of(await failed(12, "agent_failed", "stop_check_timed_out: the gate Stop check ran past its limit"))).toEqual(["retry_tests", "retry", "stop_check_timed_out"]);
    // The hold takes no `revise`, so no command does what the advice says: a client must not fill Retry.
    expect(await of(await failed(13, "tests_failed", "exit 1"))).toEqual(["revise", null, "tests_failed"]);
    expect(await of(await h.itemIn({ ...hold, blocked_reason: "repeated_failure" }, 14))).toEqual(["revise", "revise", null]);
    expect(await of(await h.itemIn({ stage: "RUNNING" }, 15))).toEqual([null, null, null]);
  });

  it("is not a decision once nobody is waited on (a merged item), and an unknown item is a 404", async () => {
    const h = await setup();
    const done = await h.itemIn({ stage: "CLOSED", close_reason: "completed", merge_sha: "abc1234" }, 2);
    expect((await h.decision(done)).waiting).toBe(false);
    expect((await h.get("/api/v1/chat/decision?item=wi_missing")).status).toBe(404);
  });

  it("takes the newest factory message that is not a refusal as the evidence, and In short from the waiting spec", () => {
    const d = decisionOf({
      item: { id: "wi_t", title: "T", why: { next_actor: "human", reason_code: "spec_pending" } },
      thread: [
        { role: "factory", kind: "spec", body: "older spec" },
        { role: "factory", kind: "status", body: "newest status" },
        { role: "owner", kind: "approve", body: "/approve" },
        { role: "factory", kind: "refused", body: "`/approve` was not applied: no" },
      ],
      commands: [], spec: { in_short: "AS-IS → TO-BE" }, proposals: [{ id: "prop_1", commands: [{ line: "/approve ship it" }] }],
      decision: { advice: "approve_plan", main_action: "approve", failure: null },
    });
    expect(d).toMatchObject({ waiting: true, evidence: "newest status", in_short: "AS-IS → TO-BE", proposals: [{ id: "prop_1", lines: ["/approve ship it"] }] });
  });
});

describe("chat.decision carries the build's state", () => {
  const base = { thread: [], commands: [], spec: null, proposals: [], decision: { advice: null, main_action: null, failure: null } };
  it("gives the item's stage and its merge readiness, null when the item has none", () => {
    const why = { next_actor: "human" };
    expect(decisionOf({ ...base, item: { id: "wi_t", title: "T", why, stage: "REVIEW", merge: { enabled: false, reason: "merge check running" }, has_changes: true } })).toMatchObject({ stage: "REVIEW", merge: { enabled: false, reason: "merge check running" }, has_changes: true });
    expect(decisionOf({ ...base, item: { id: "wi_t", title: "T", why } })).toMatchObject({ stage: null, merge: null, has_changes: false });
  });
});

describe("chat.command", () => {
  it("a button press sends the typed command's request: the item changes exactly as the item page's Approve changes it", async () => {
    const h = await setup();
    const fromChat = await h.itemIn(SPEC_PENDING, 3);
    const fromPage = await h.itemIn(SPEC_PENDING, 4);
    expect((await h.chat(fromChat, { command: "approve" })).status).toBe(200);
    expect((await h.post(`/api/v1/items/${encodeURIComponent(fromPage.id)}/commands`, { command: "approve" })).status).toBe(202);
    await h.controller.tickCommands();
    const [a, b] = [await h.shape(fromChat), await h.shape(fromPage)];
    expect(a.item.stage).toBe("RUNNING");
    expect(a).toEqual(b);
    expect((await h.store.listAppCommandRequestsForItem(fromChat.id, 10)).map((r) => [r.command, r.actor, r.args])).toEqual([["approve", OWNER, { work_item_id: fromChat.id }]]);
  });

  it("refuses what the item commands route refuses, before any write: an unknown command and a reject without its reason", async () => {
    const h = await setup();
    const it = await h.itemIn(SPEC_PENDING, 5);
    expect((await h.chat(it, { command: "launch" })).status).toBe(400);
    const reject = await h.chat(it, { command: "reject" });
    expect(reject.status).toBe(400);
    expect(JSON.parse(reject.body).error).toMatch(/reject needs text/);
    expect(await h.store.listAppCommandRequestsForItem(it.id, 10)).toEqual([]);
  });

  it("a reply is read as a plain comment into pending proposals; nothing applies until Confirm all, which applies it once", async () => {
    const h = await setup();
    const it = await h.itemIn(SPEC_PENDING, 6);
    const before = await h.store.getWorkItem(it.id);
    expect((await h.chat(it, { command: "sentence", note: "looks good, ship it" })).status).toBe(200);
    await h.controller.tickCommands();
    expect(h.llm.calls).toBe(1);
    const [p] = (await h.decision(it)).proposals;
    expect(p!.lines).toEqual(["/approve ship it"]);
    expect(await h.store.getWorkItem(it.id)).toEqual(before);

    expect((await h.chat(it, { command: "proposal_confirm", proposal: p!.id })).status).toBe(200);
    await h.controller.tickCommands();
    expect((await h.store.getWorkItem(it.id))!.stage).toBe("RUNNING");
    expect((await h.store.listCommandProposals(p!.id)).map((r) => [r.status, r.answered_by])).toEqual([["applied", OWNER]]);
    expect((await h.decision(it)).proposals).toEqual([]);
  });

  it("Cancel marks the proposal cancelled and applies nothing", async () => {
    const h = await setup();
    const it = await h.itemIn(SPEC_PENDING, 7);
    await h.chat(it, { command: "sentence", note: "ship it" });
    await h.controller.tickCommands();
    const [p] = (await h.decision(it)).proposals;
    const before = await h.store.getWorkItem(it.id);
    expect((await h.chat(it, { command: "proposal_cancel", proposal: p!.id })).status).toBe(200);
    await h.controller.tickCommands();
    expect((await h.store.listCommandProposals(p!.id)).map((r) => r.status)).toEqual(["cancelled"]);
    expect((await h.store.getWorkItem(it.id))!.stage).toBe(before!.stage);
    expect((await h.decision(it)).proposals).toEqual([]);
  });
});

describe("the chat decision's result line", () => {
  it("an Approve the owner check refuses reads as a refusal (Notice), not as sent; an applied one as done; a 400 as its error", () => {
    expect(resultOf({ ok: true, status: 200, value: { outcome: "refused", refusal: "`/approve` was not applied: only the owner may send this command" } })).toHaveProperty("refusal");
    expect(resultOf({ ok: true, status: 200, value: { outcome: "applied", refusal: null } })).toEqual({ outcome: { tone: "status", text: "Done" } });
    expect(resultOf({ ok: true, status: 200, value: {} })).toEqual({ outcome: { tone: "status", text: "sent" } });
    expect(resultOf({ ok: false, status: 400, value: { error: "reject needs text: your reason" } })).toEqual({ refusal: expect.stringContaining("reject needs text") });
  });
});

describe("chat.mode", () => {
  it("reads the default ask_irreversible with nothing stored, then the stored owner setting", async () => {
    const h = await setup();
    expect((await h.get("/api/v1/chat/mode")).value).toEqual({ mode: "ask_irreversible" });
    await h.store.setSettingOverride({ key: "permission_mode", project: "", value: '"ask_all"', actor: OWNER });
    expect((await h.get("/api/v1/chat/mode")).value).toEqual({ mode: "ask_all" });
  });
});

/** The chat over stored items: the model makes `calls` (feature ids), then answers `reply` of the items' short ids. With no calls the question is a status one, whose digest is read for it. */
async function cardTurn() {
  const h = await setup();
  h.d.commands = { ...h.d.commands!, allowed: async () => ({ allow: true }) }; // the owner check the page has, which Merge needs
  const system = { kind: "system" as const, id: "system:test" };
  let n = 100;
  const add = async (title: string, patch: WorkItemPatch, run = false, local = false): Promise<WorkItem> => {
    const source = local ? { type: "local" as const, id: `local-${++n}`, link: `local:local-${n}` } : issueRef(++n);
    const { item } = await h.store.createWorkItem({ source, requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [], title }, system);
    const r = await h.store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "setup", patch: { tier: 2, ...patch }, ...(run && { enqueue: { kind: "implement" as const, idempotency_key: `run-${n}` } }) });
    if (!r.ok) throw new Error("setup");
    return r.item;
  };
  const spec = (title: string) => add(title, SPEC_PENDING);
  const merge = (title: string) => add(title, { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending" }, false, true);
  const running = (title: string) => add(title, { stage: "RUNNING" }, true);
  const ask = async (calls: readonly string[], reply: string, beforeReply: () => void = () => {}, show?: readonly WorkItem[]) => {
    const steps: LLMResponse[] = [
      ...(calls.length === 0 ? [] : [{ text: "", tool_calls: calls.map((id, k) => ({ id: `c${k}`, name: "call_feature", arguments: JSON.stringify(id.includes(" ") ? { id: id.split(" ")[0], input: { id: id.split(" ")[1] } } : { id, input: {} }) })), stop_reason: "end" as const, usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }]),
      // The model names the items the question is about; none named, no call.
      ...(show ? [{ text: "", tool_calls: [{ id: "cs", name: "show_cards", arguments: JSON.stringify({ ids: show.map((it) => it.id) }) }], stop_reason: "end" as const, usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } }] : []),
      { text: reply, stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null } },
    ];
    let at = 0;
    const llm: LLMProvider = {
      async complete() {
        if (at === steps.length - 1) beforeReply();
        return steps[at++]!;
      },
    };
    h.d.settings = { ask: { llm, log: silent }, resolveProject: async () => null, repo: { owner: "o", name: "r" } } as unknown as NonNullable<PauseDeps["settings"]>;
    const r = await h.post("/api/v1/chat/send", { text: calls.length === 0 ? "What needs me today?" : "Tell me about the items I named yesterday." });
    expect(r.status).toBe(200);
    return JSON.parse(r.body) as {
      outcome: string; reply: string;
      items?: { cards: { id: string; title: string; why: { reason_code: string }; commands: { name: string; allowed: boolean }[] }[]; bulk?: { command: string; rows: { id: string; title: string }[] } };
    };
  };
  return { ...h, spec, merge, running, ask };
}
const shortId = (it: WorkItem) => it.id.slice(3, 11);
const naming = (items: readonly WorkItem[]) => items.map((it) => `- ${it.title} (${shortId(it)})`).join("\n");

describe("a chat reply's item cards, through chat.send over stored items", () => {
  it("one item the owner may merge is a card whose first command is Merge, as chat.decision gives it", async () => {
    const h = await cardTurn();
    const it = await h.merge("Faster start");
    const { items } = await h.ask(["overview.brief"], naming([it]), undefined, [it]);
    expect(items!.bulk).toBeUndefined();
    expect(items!.cards.map((c) => [c.id, c.title, c.why.reason_code, c.commands[0]])).toEqual([[it.id, "Faster start", "merge_pending", { name: "merge", allowed: true, reason: null }]]);
    expect((await h.decision(it)).commands[0]).toMatchObject({ name: "merge", allowed: true });
  });

  it("items waiting to merge, read by overview.brief alone, are one bulk card; another ask is its own card", async () => {
    const h = await cardTurn();
    const merges = [await h.merge("First"), await h.merge("Second"), await h.merge("Third")];
    const plan = await h.spec("A plan");
    const { items } = await h.ask(["overview.brief"], naming([...merges, plan]), undefined, [...merges, plan]);
    expect(items!.bulk!.command).toBe("merge");
    expect(items!.bulk!.rows.map((r) => r.id).sort()).toEqual(merges.map((m) => m.id).sort());
    expect(items!.cards.map((c) => c.id)).toEqual([plan.id]);
    expect(items!.cards[0]!.commands.map((c) => c.name)).toEqual(expect.arrayContaining(["approve", "reject", "revise"]));
    expect(items!.cards[0]!.commands.map((c) => c.name)).not.toContain("merge");
    // Showing cards sends nothing.
    for (const it of [...merges, plan]) expect(await h.store.listAppCommandRequestsForItem(it.id, 10)).toEqual([]);
  });

  it("a status question answered in one step, from the digest read for it, has the same cards", async () => {
    const h = await cardTurn();
    const merges = [await h.merge("First"), await h.merge("Second")];
    const plan = await h.spec("A plan");
    const { items } = await h.ask([], naming([...merges, plan]), undefined, [...merges, plan]);
    expect(items!.bulk!.rows.map((r) => r.id).sort()).toEqual(merges.map((m) => m.id).sort());
    expect(items!.cards.map((c) => c.id)).toEqual([plan.id]);
  });

  it("one item read by items.get that waits on the owner is a card, whether or not the reply names it", async () => {
    const h = await cardTurn();
    const plan = await h.spec("A plan");
    const { items } = await h.ask([`items.get ${plan.id}`], "It waits for your approval.", undefined, [plan]);
    expect(items!.cards.map((c) => c.id)).toEqual([plan.id]);
    expect(items!.cards[0]!.commands.map((c) => c.name)).toEqual(expect.arrayContaining(["approve"]));
  });

  it("a reply with no card does not point to buttons", async () => {
    const h = await cardTurn();
    const run = await h.running("Busy");
    const { items, reply } = await h.ask([`items.get ${run.id}`], "It is running. Use the buttons under this reply to answer.", undefined, [run]);
    expect(items).toBeUndefined();
    expect(reply).not.toMatch(/button/i);
  });

  it("a reply to a question about the factory carries no card, though its reads returned items that need the owner", async () => {
    const h = await cardTurn();
    await h.spec("A plan");
    await h.merge("First");
    await h.merge("Second");
    expect((await h.ask(["overview.brief", "items.list"], "Main is green.")).items).toBeUndefined();
    expect((await h.ask([], "Main is green.")).items).toBeUndefined();
  });

  it("a reply about one item the owner may merge has that item's card with its Merge, and no bulk card with the others", async () => {
    const h = await cardTurn();
    const [one] = [await h.merge("First"), await h.merge("Second")];
    const { items } = await h.ask(["overview.brief"], `${shortId(one!)} waits to merge.`, undefined, [one!]);
    expect(items!.bulk).toBeUndefined();
    expect(items!.cards.map((c) => [c.id, c.commands[0]!.name])).toEqual([[one!.id, "merge"]]);
  });

  it("an id the model names that no read of the turn returned gets no card", async () => {
    const h = await cardTurn();
    const read = await h.spec("Read");
    const unread = await h.spec("Not read");
    const { items } = await h.ask([`items.get ${read.id}`], "It waits.", undefined, [read, unread]);
    expect(items!.cards.map((c) => c.id)).toEqual([read.id]);
  });

  it("at most 8 items get a card, cards and bulk rows together, whatever the reply names", async () => {
    const h = await cardTurn();
    const plans: WorkItem[] = [];
    for (let i = 0; i < 10; i++) plans.push(await h.spec(`Plan number ${i}`));
    const merges = [await h.merge("First"), await h.merge("Second")];
    const { items } = await h.ask(["overview.brief", "items.list"], naming([...plans, ...merges]), undefined, [...plans, ...merges]);
    expect(items!.cards.length + (items!.bulk?.rows.length ?? 0)).toBe(8);
  });

  it("an item both reads return, once by its short id and once by its full id, shows once", async () => {
    const h = await cardTurn();
    const plan = await h.spec("A plan");
    const merges = [await h.merge("First"), await h.merge("Second")];
    for (const calls of [["overview.brief", "items.list"], ["items.list", "overview.brief"]]) {
      const { items } = await h.ask(calls, naming([plan, ...merges]), undefined, [plan, ...merges]);
      expect(items!.cards.map((c) => c.id)).toEqual([plan.id]);
      expect(items!.bulk!.rows.map((r) => r.id).sort()).toEqual(merges.map((m) => m.id).sort());
    }
  });

  it("an item the model names in show_cards gets its card, whether or not the reply names it", async () => {
    const h = await cardTurn();
    const [a, b] = [await h.spec("Add a chat panel"), await h.spec("Export the spend table")];
    const { items } = await h.ask(["overview.brief"], `${shortId(a!)} waits for you.`, undefined, [a!, b!]);
    expect(items!.cards.map((c) => c.id).sort()).toEqual([a!.id, b!.id].sort());
    expect((await h.ask(["overview.brief"], "Two things need you.", undefined, [a!, b!])).items!.cards).toHaveLength(2);
  });

  it("a named item that does not wait for the owner gets no card", async () => {
    const h = await cardTurn();
    const it = await h.running("Building now");
    expect((await h.ask(["items.list"], naming([it]), undefined, [it])).items).toBeUndefined();
  });

  it("loses only the sentence that tells the owner to type a command; a line that names an item stays", async () => {
    const h = await cardTurn();
    const it = await h.spec("A plan");
    const id = shortId(it);
    const r = await h.ask(["overview.brief"], `- **A plan** (${id}) waits (it takes /approve and /reject). Type \`/approve\` to start it.\nIt waits since Monday.`, undefined, [it]);
    expect(r.reply).toBe(`- **A plan** (${id}) waits (it takes /approve and /reject).\nIt waits since Monday.`);
    // With no card there is no button, so the words stay.
    expect((await h.ask(["overview.brief"], "Type /approve to start it.")).reply).toBe("Type /approve to start it.");
  });

  it("a reply with no card says nothing of buttons under it; with a card the sentence stays", async () => {
    const h = await cardTurn();
    const it = await h.spec("A plan");
    const said = `${shortId(it)} waits for your approval. Use the buttons under this reply.`;
    expect((await h.ask(["overview.brief"], said, undefined, [it])).reply).toBe(said);
    // A turn that read no item needing the owner has no card.
    const quiet = await cardTurn();
    await quiet.running("Building now");
    expect((await quiet.ask(["items.list"], "One plan waits for your approval. Use the buttons under this reply.", undefined, [])).reply).toBe("One plan waits for your approval.");
  });

  it.each([
    ["It waits for you to merge it with the Merge button under this reply.", "It waits for you to merge it."],
    ["The plan is ready.\n\n- Use the Approve and Revise buttons below.\n- It is tier 2.", "The plan is ready.\n\n- It is tier 2."],
    ["Under this reply you find a Merge button.", "Open the item to act on it."],
    ["머지를 기다려요. 아래 버튼을 눌러 주세요.", "머지를 기다려요."],
    ["The Regenerate button sits beside Copy. Buttons in the sidebar are larger.", "The Regenerate button sits beside Copy. Buttons in the sidebar are larger."],
  ])("withoutButtonClaims(%j)", (reply, want) => expect(withoutButtonClaims(reply)).toBe(want));

  it("a card that cannot be built leaves the cards out; the answered turn keeps its reply", async () => {
    const h = await cardTurn();
    const it = await h.spec("A plan");
    const r = await h.ask(["overview.brief"], naming([it]), () => {
      h.d.store = new Proxy(h.store, { get: (s, k) => (k === "listStateChanges" ? async () => { throw new Error("store down"); } : Reflect.get(s, k, s)) });
    }, [it]);
    expect(r).toMatchObject({ outcome: "answered", reply: naming([it]) });
    expect(r.items).toBeUndefined();
  });
});

describe("the prompt", () => {
  it("tells the chat the page has the buttons, so it never asks for a typed command", () => {
    expect(CHAT_SYSTEM).toMatch(/buttons for each item you named in show_cards that needs the owner \(up to 8\)[^.]*[.] Never tell the owner to type a command/);
  });
});
