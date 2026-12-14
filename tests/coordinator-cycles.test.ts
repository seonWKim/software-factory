// The coordinator cycle's gates (design 05-coordinator, 06-spend): no agent call when no item waits for a merge, none
// at the UTC-day limit (with one owner question per UTC day), and the common /approve <usd> and /reject answering
// that question. The agent is a scripted double with a cost, the clock a FakeClock: no live model.

import { describe, expect, it } from "vitest";
import { coordinatorLimitKey } from "../src/core/spend.js";
import { OwnerAuth } from "../src/core/authorize.js";
import { type LocalCliDeps, runLocalCli } from "../src/core/local-cli.js";
import { LocalSource } from "../src/impl/source/local-source.js";
import { ControllerRole } from "../src/runtime/roles/controller-role.js";
import type { CoordinatorPorts } from "../src/core/controller-deps.js";
import { COORDINATOR_LEASE, CYCLE, CYCLE_MS, Coordinator, type CoordinatorAgent, NOTHING_TO_DO, type TickResult } from "../src/coordinator/cycle.js";
import { CoordinatorStore } from "../src/coordinator/store.js";
import { StoreLease, syncLeaseOps } from "../src/core/lease.js";
import { awaitingMerge } from "../src/shared/phase.js";
import type { Tier, UserId, WorkItem } from "../src/shared/types.js";
import { openQuestions, postToThread, threadLine } from "../src/core/factory-thread.js";
import { FACTORY_THREAD } from "../src/shared/stores/chat.js";
import { COORDINATOR_COMMANDS, type ChatAnswer, type CoordinatorChatParts, commandRefusal } from "../src/coordinator/cycle.js";
import type { FactoryStore } from "../src/interfaces/factory-store.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import type { FakeClock } from "../src/impl/clock/fake-clock.js";
import { cleanScanner, config, silent } from "./helpers/fakes/config.js";
import { answers } from "./helpers/local-cli.js";
import { PROJECT_KEY, newStore, system } from "./helpers/store.js";

const KEY = "spend.coordinator_daily_usd";
const OWNER = "local:me" as UserId;
const DAY_MS = 24 * 3_600_000;

/** A local tier 1 item waiting for a merge. */
async function seedWaiting(store: FactoryStore, tier: Tier = 1, id = "coord-1"): Promise<WorkItem> {
  const { item } = await store.createWorkItem({ source: { type: "local", id, link: `local:${id}` }, title: "item", requester_id: OWNER, project: PROJECT_KEY, problem: "p", resources: [] }, system);
  const r = await store.transition({ id: item.id, expected_version: item.version, actor: system, reason: "test_seed", patch: { stage: "REVIEW", blocked_on: "human", blocked_reason: "merge_pending", tier } });
  if (!r.ok) throw new Error(r.reason);
  return { ...item, ...r.item };
}

/**
 * A coordinator over `store` whose agent costs `cost` per call and proposes nothing. The daily limit is read from the
 * stored setting override (default 5), as the controller's live settings read it; the question goes through the store.
 */
function coordinator(store: FactoryStore, clock: FakeClock, cost = 3) {
  const calls: string[] = [];
  /** Set to make the next question write fail, as a failed UI scan or kernel commit would. */
  const faults = { alert: false };
  const agent: CoordinatorAgent = async ({ cycle_id }) => (calls.push(cycle_id), { status: "completed", actions: [], transcript_link: null, cost_usd: cost, tokens: 100 });
  const ports: CoordinatorPorts = {
    settings: async () => {
      const o = (await store.listSettingOverrides()).find((x) => x.key === KEY && x.project === "");
      return { on: true, max_tier: 2, daily_usd: o ? (JSON.parse(o.value) as number) : 5 };
    },
    waiting: async () => (await store.listWorkItemsWhere({ stage: "REVIEW", blocked_on: "human", limit: 50 })).filter(awaitingMerge),
    merge: async () => null,
    limitReached: async ({ alert, dedupe_ms }) => {
      if (faults.alert) throw ((faults.alert = false), new Error("alert write failed"));
      await store.recordAlert(alert, dedupe_ms);
    },
  };
  const lease = new StoreLease(syncLeaseOps(store, COORDINATOR_LEASE), clock, { lease_ms: 60_000, heartbeat_ms: 10_000 }, "a");
  const c = new Coordinator({ store: new CoordinatorStore(storeSql(store)), lease, agent, clock, log: silent }, ports);
  /** The next due cycle: moves the clock on by one cycle first (except the first). */
  let first = true;
  const next = async (): Promise<Extract<TickResult, { kind: "ran" }>> => {
    if (!first) clock.advance(CYCLE_MS);
    first = false;
    const t = await c.tick();
    if (t.kind !== "ran") throw new Error(t.kind);
    return t;
  };
  return { calls, next, faults };
}

const limitAlerts = async (store: FactoryStore) => (await store.listAlerts({ limit: 100 })).filter((a) => a.pattern === "coordinator_limit");
/**
 * The common `approve [<usd>]` or `reject` with no item ID, as the owner (or someone else) types it at the CLI: the CLI
 * checks and stores the command, and the controller's commands unit applies it on its next poll. The first call claims
 * the owner for OWNER, as the CLI's first command does.
 */
function answerer(store: FactoryStore, clock: FakeClock) {
  const controller = new ControllerRole({ store, sources: [new LocalSource(store)], auth: new OwnerAuth(store), clock, config, log: silent, scanner: cleanScanner, repeated_failure_rule: false });
  let n = 0;
  const deps = (user: UserId): LocalCliDeps => ({ store, identity: { user, from: "git user.email" }, project: async () => PROJECT_KEY, read: async () => "b", newId: () => `id${++n}`, clock: async () => clock, answers });
  const answer = async (command: "approve" | "reject", value: string | null = null, user: UserId = OWNER) => {
    const r = await runLocalCli(deps(user), { action: "settle", command, ...(value !== null ? { value } : {}) });
    await controller.tickIntake();
    return r;
  };
  /** OWNER's first CLI command, which claims the owner. */
  const claim = () => runLocalCli(deps(OWNER), { action: "create", title: "claims the owner", bodyFile: "b" });
  return Object.assign(answer, { claim });
}

/** Runs cycles at $3 each until the $5 limit stops one: two calls ($6), then the stopped cycle. */
async function reachLimit(store: FactoryStore, clock: FakeClock) {
  await seedWaiting(store);
  const c = coordinator(store, clock);
  await c.next();
  await c.next();
  expect(c.calls).toHaveLength(2);
  const stopped = await c.next();
  return { ...c, stopped };
}

describe("the nothing-to-do gate", () => {
  it("a due cycle with no item waiting for a merge calls no agent, stores one skipped row and moves its due time", async () => {
    const { store, clock } = await newStore();
    const c = coordinator(store, clock);
    const start = clock.now().getTime();
    const t = await c.next();
    expect(c.calls).toEqual([]);
    expect(t.actions).toMatchObject([{ command: CYCLE, outcome: "skipped", work_item_id: null, reason: NOTHING_TO_DO }]);
    expect(NOTHING_TO_DO).toContain("nothing to do");
    const coord = new CoordinatorStore(storeSql(store));
    expect(await coord.actions(t.cycle_id)).toMatchObject([{ command: CYCLE, outcome: "skipped", reason: NOTHING_TO_DO }]);
    expect(await coord.dueAt()).toBe(new Date(start + CYCLE_MS).toISOString());
    // No agent call stores no spend.
    expect((await coord.spendOn("2026-01-01")).cycles).toBe(0);
    // The next due cycle with an item waiting calls the agent.
    await seedWaiting(store);
    await c.next();
    expect(c.calls).toHaveLength(1);
  });
});

describe("the UTC-day limit", () => {
  it("at the limit the next due cycle calls no agent and stores one skipped row naming the limit", async () => {
    const { store, clock } = await newStore();
    const { calls, stopped, next } = await reachLimit(store, clock);
    expect(calls).toHaveLength(2);
    expect(stopped.actions).toHaveLength(1);
    expect(stopped.actions[0]).toMatchObject({ command: CYCLE, outcome: "skipped", work_item_id: null });
    expect(stopped.actions[0]!.reason).toContain("daily limit");
    expect(stopped.actions[0]!.reason).toContain(`${KEY} $5.00`);
    await next();
    expect(calls).toHaveLength(2);
  });

  it("stores exactly one Needs-you question per UTC day, with the current and the proposed limit", async () => {
    const { store, clock } = await newStore();
    const { next } = await reachLimit(store, clock);
    await next();
    await next();
    const alerts = await limitAlerts(store);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.pattern_key).toBe(coordinatorLimitKey("2026-01-01"));
    expect(alerts[0]!.detail).toContain("Current limit $5.00");
    expect(alerts[0]!.detail).toContain("proposed limit $10.00");
    expect(alerts[0]!.detail).toContain("approve 10");
  });

  it("a question write that fails stores no stop, so the next due cycle asks again", async () => {
    const { store, clock } = await newStore();
    await seedWaiting(store);
    const c = coordinator(store, clock);
    await c.next();
    await c.next();
    c.faults.alert = true;
    await expect(c.next()).rejects.toThrow("alert write failed");
    expect(await limitAlerts(store)).toEqual([]);
    const stopped = await c.next();
    expect(stopped.actions[0]).toMatchObject({ command: CYCLE, outcome: "skipped" });
    expect(c.calls).toHaveLength(2);
    expect(await limitAlerts(store)).toHaveLength(1);
  });
});

describe("answering the question with the common /approve and /reject", () => {
  it("/approve 10 sets spend.coordinator_daily_usd to 10, and cycles run again while today's spend is below it", async () => {
    const { store, clock } = await newStore();
    const { calls, next } = await reachLimit(store, clock);
    const r = await answerer(store, clock)("approve", "10");
    expect(r).toMatchObject({ code: 0, lines: [expect.stringContaining("sets spend.coordinator_daily_usd to $10.00")] });
    const override = (await store.listSettingOverrides()).find((o) => o.key === KEY);
    expect(override).toMatchObject({ project: "", value: "10", set_by: OWNER });
    // The answer is on the alert: it is dismissed by the owner, so it leaves Needs you.
    expect((await limitAlerts(store))[0]!.dismissed_at).toBeDefined();
    // $6 spent is below $10: the next cycle calls the agent ($9), and the one after that too ($12), then it stops.
    await next();
    expect(calls).toHaveLength(3);
    await next();
    expect(calls).toHaveLength(4);
    const stopped = await next();
    expect(calls).toHaveLength(4);
    expect(stopped.actions[0]!.reason).toContain(`${KEY} $10.00`);
    // Still one question that day: the answered one is not asked again.
    expect(await limitAlerts(store)).toHaveLength(1);
  });

  it("/approve needs a positive amount and the owner; a refusal sets nothing", async () => {
    const { store, clock } = await newStore();
    await reachLimit(store, clock);
    const answer = answerer(store, clock);
    for (const v of [null, "0", "$0.00"]) expect(await answer("approve", v)).toMatchObject({ code: 1, lines: [expect.stringContaining("positive dollar amount")] });
    // A bare `approve` with a word that is not an amount is the item command it reads as, which needs an item.
    expect((await answer("approve", "ten")).code).toBe(1);
    // OWNER claims the owner with a first command; someone else's answer is refused.
    await answer.claim();
    expect(await answer("approve", "10", "local:someone-else" as UserId)).toMatchObject({ code: 1, lines: [expect.stringContaining("only the owner")] });
    expect((await store.listSettingOverrides()).find((o) => o.key === KEY)).toBeUndefined();
    expect((await limitAlerts(store))[0]!.dismissed_at).toBeUndefined();
  });

  it("/reject keeps cycles stopped for the rest of the UTC day and leaves spend.coordinator_daily_usd unchanged", async () => {
    const { store, clock } = await newStore();
    const { calls, next } = await reachLimit(store, clock);
    const answer = answerer(store, clock);
    const r = await answer("reject");
    expect(r).toMatchObject({ code: 0, lines: [expect.stringContaining("stay stopped until the UTC day ends")] });
    expect((await store.listSettingOverrides()).find((o) => o.key === KEY)).toBeUndefined();
    expect((await limitAlerts(store))[0]!.dismissed_at).toBeDefined();
    // A second answer finds no open question.
    expect((await answer("approve", "10")).code).toBe(1);
    expect((await store.listSettingOverrides()).find((o) => o.key === KEY)).toBeUndefined();
    // Every due cycle left that UTC day stops; none asks again.
    for (let i = 0; i < 4; i++) expect((await next()).actions[0]).toMatchObject({ command: CYCLE, outcome: "skipped" });
    expect(calls).toHaveLength(2);
    expect(await limitAlerts(store)).toHaveLength(1);
    // The next UTC day starts with no coordinator spend: cycles run again.
    clock.advance(DAY_MS);
    await next();
    expect(calls).toHaveLength(3);
  });
});

describe("the Factory thread (design 05-coordinator, 04-chat-agent)", () => {
  const done = (a: Partial<ChatAnswer>): ChatAnswer => ({ status: "completed", reply: "", commands: [], question: null, cost_usd: 0.1, tokens: 10, ...a });

  /** A coordinator whose chat agent answers `answers` in turn; `merges` and `stored` record what its commands did. Everything is a fake. */
  async function thread(max_tier: number, answers: ChatAnswer[]) {
    const { store, clock } = await newStore();
    const merges: string[] = [];
    const stored: string[] = [];
    const prompts: string[][] = [];
    const items = new Map<string, WorkItem>();
    const chat: CoordinatorChatParts = {
      threads: store,
      agent: async ({ history }) => (prompts.push(history.map((m) => m.content)), answers.shift() ?? done({})),
      item: async (t) => items.get(t),
      command: async (command, item) => (stored.push(`${command} ${item.id}`), null),
      createTask: async (title) => (stored.push(`task create ${title}`), null),
      clean: async (t) => t,
    };
    const ports: CoordinatorPorts = {
      settings: async () => ({ on: true, max_tier, daily_usd: 100 }), waiting: async () => [],
      merge: async (id) => (merges.push(id), null), limitReached: async () => {},
    };
    const lease = new StoreLease(syncLeaseOps(store, COORDINATOR_LEASE), clock, { lease_ms: 60_000, heartbeat_ms: 10_000 }, "a");
    const agent: CoordinatorAgent = async () => ({ status: "completed", actions: [], transcript_link: null, cost_usd: null, tokens: 0 });
    const c = new Coordinator({ store: new CoordinatorStore(storeSql(store)), lease, agent, clock, log: silent, chat }, ports);
    const owner = (text: string) => postToThread(store, [{ role: "user", content: text }]);
    const lines = async () => (await store.listChatMessages(FACTORY_THREAD)).map((m) => m.content);
    const seed = async (tier: Tier, id: string) => { const it = await seedWaiting(store, tier, id); items.set(it.id, it); return it; };
    return { c, store, owner, lines, merges, stored, prompts, seed };
  }

  it("answers an owner line once: reply and a progress line per command, and no second run for the same line", async () => {
    const t = await thread(2, [done({ reply: "On it.", commands: [{ command: "approve", item: "nope", text: "", reason: "safe" }] })]);
    await t.owner("Coordinator, approve the safe plans");
    expect(await t.c.chatStep()).toBe("ran");
    const lines = await t.lines();
    expect(lines[0]).toBe("Coordinator, approve the safe plans");
    expect(lines).toContain("On it.");
    expect(lines.some((l) => l.startsWith("[progress] refused approve"))).toBe(true); // "nope" names no item
    expect(await t.c.chatStep()).toBe("idle");
  });

  it("takes each command through its capability and shows a progress line; refuses a command outside the set", async () => {
    const answers: ChatAnswer[] = [];
    const t = await thread(2, answers);
    const { id } = await t.seed(1, "b");
    const at = (command: string, text = "") => ({ command, item: id, text, reason: "" });
    answers.push(done({ reply: "Done.", commands: [at("approve"), at("revise", "tighten it"), { ...at("task create", "write docs"), item: null }, at("delete"), at("merge")] }));
    await t.owner("Coordinator, go");
    await t.c.chatStep();
    const progress = (await t.lines()).filter((l) => l.startsWith("[progress]"));
    expect(t.stored).toEqual([`approve ${id}`, `revise ${id}`, "task create write docs"]);
    expect(t.merges).toEqual([id]);
    expect(progress).toHaveLength(5);
    expect(progress.some((l) => l.includes("refused delete") && l.includes("takes only"))).toBe(true);
    for (const c of COORDINATOR_COMMANDS) expect(commandRefusal(c)).toBeNull();
  });

  it("merges a tier-3 item with auto_merge_max_tier at 5 and not at 2; never a tier-4 item", async () => {
    const merge = (id: string) => done({ commands: [{ command: "merge", item: id, text: "", reason: "" }] });
    for (const [max, tier, merged] of [[2, 3, false], [5, 3, true], [5, 4, false], [3, 3, true]] as const) {
      const answers: ChatAnswer[] = [];
      const t = await thread(max, answers);
      const it = await t.seed(tier, `m${max}${tier}`);
      answers.push(merge(it.id));
      await t.owner("Coordinator, merge it");
      await t.c.chatStep();
      expect(t.merges).toEqual(merged ? [it.id] : []);
    }
  });

  it("stores a question as buttons and resumes the run from the stored answer, in a second worker with no shared state", async () => {
    const answers = [done({ question: { text: "Merge both?", options: ["Yes", "No"] } }), done({ reply: "Merged both." })];
    const t = await thread(2, answers);
    await t.owner("Coordinator, what now?");
    await t.c.chatStep();
    const [q] = openQuestions(await t.store.listChatMessages(FACTORY_THREAD));
    expect(q).toMatchObject({ text: "Merge both?", options: ["Yes", "No"] });
    // Until a click, no run resumes.
    expect(await t.c.chatStep()).toBe("idle");
    await postToThread(t.store, [threadLine.answer(q!.id, "Yes")]);
    expect(openQuestions(await t.store.listChatMessages(FACTORY_THREAD))).toEqual([]);
    // The run resumes from the stored thread alone: the answer is in the prompt, whichever worker takes it.
    expect(await t.c.chatStep()).toBe("ran");
    expect(t.prompts.at(-1)!.some((l) => l.startsWith(`[answer ${q!.id}] Yes`))).toBe(true);
    expect((await t.lines()).at(-1)).toBe("Merged both.");
  });

  it("two workers handling one owner line run it once", async () => {
    const t = await thread(2, [done({ reply: "once" })]);
    await t.owner("Coordinator, hi");
    const results = await Promise.all([t.c.chatStep(), t.c.chatStep()]);
    expect(results.filter((r) => r === "ran")).toHaveLength(1);
    expect((await t.lines()).filter((l) => l === "once")).toHaveLength(1);
  });

  it("a cycle that acts posts one loop report to the thread; a cycle with nothing to do posts none", async () => {
    const idle = await thread(2, []);
    await idle.c.tick();
    expect(await idle.lines()).toEqual([]);
    const { store, clock } = await newStore();
    await seedWaiting(store, 3);
    const ports: CoordinatorPorts = { settings: async () => ({ on: true, max_tier: 2, daily_usd: 100 }), waiting: async () => (await store.listWorkItemsWhere({ stage: "REVIEW", blocked_on: "human", limit: 50 })), merge: async () => null, limitReached: async () => {} };
    const lease = new StoreLease(syncLeaseOps(store, COORDINATOR_LEASE), clock, { lease_ms: 60_000, heartbeat_ms: 10_000 }, "a");
    const agent: CoordinatorAgent = async ({ items }) => ({ status: "completed", actions: [{ command: "merge", work_item_id: items[0]!.id, reason: "ready" }], transcript_link: null, cost_usd: 0, tokens: 1 });
    const chat = { threads: store } as unknown as CoordinatorChatParts;
    const c = new Coordinator({ store: new CoordinatorStore(storeSql(store)), lease, agent, clock, log: silent, chat }, ports);
    await c.tick();
    const lines = (await store.listChatMessages(FACTORY_THREAD)).map((m) => m.content);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[report\] cycle coordinator-.*1 refused/); // tier 3 over max 2: the gate refuses it
  });
});
