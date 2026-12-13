// overview.brief (design 04-chat-agent): the chat's digest. Called in process through the registry, as the chat calls it,
// and compared with what the dashboard shows for the same store.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import { CHAT_EVAL_FIXTURE, CHAT_EVAL_FIXTURE_LARGE, chatEvalCaller } from "../src/core/chat-eval.js";
import { BRIEF_ROWS, type BriefInput, type BriefItem, overviewBrief } from "../src/core/overview-brief.js";
import { CALL_FEATURE_MAX_CHARS } from "../src/core/trim-result.js";
import { GreenBaseStore } from "../src/controller/units/local-merge/green-base.js";
import { storeSql } from "../src/impl/store/sql/store-sql.js";
import { ALERT_DEDUPE_MS, REVERTED_TO_GREEN } from "../src/shared/alerts.js";
import { whenText } from "../src/shared/plain-words.js";
import { alarmFullText } from "../src/ui/alarms.js";
import { claimRequested } from "./helpers/bus-claim.js";
import { w1 } from "./helpers/store.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { enqueue, json, make, patch, seeded } from "./ui-api-fixtures.js";

type Brief = ReturnType<typeof overviewBrief>;

async function brief(d: Awaited<ReturnType<typeof seeded>>["d"]): Promise<Brief> {
  const r = await callCapability(REGISTRY, d as ServerDeps, "overview.brief", {}, new Withholder(d.scanner));
  expect(r.status).toBe(200);
  return r.value as Brief;
}

/** The seeded store with its clock moved to the next `hour` local time: asks are held before review_time (09:00), and the fake clock starts at a UTC midnight, so its local hour is the host's time zone. */
async function seededAt(hour: number) {
  const s = await seeded();
  const at = new Date(s.clock.now());
  at.setHours(hour, 0, 0, 0);
  if (at <= s.clock.now()) at.setDate(at.getDate() + 1);
  s.clock.set(at);
  return s;
}

/** The Tasks page's own rows: its `needsYou` over the items answer. Imported by a computed name, since this file is typechecked without JSX. */
async function tasksPageNeeds(items: readonly { id: string; held?: boolean }[]) {
  const { needsYou } = (await import("../web/src/views/common.js" as string)) as { needsYou: (i: typeof items) => typeof items };
  return needsYou(items);
}

const row = (n: number, over: Partial<BriefItem> = {}): BriefItem => ({
  id: `wi_${String(n).padStart(8, "0")}ffff`, title: `Item ${n}`, item_phase: "needs_approval", stage: "READY", since: "2026-12-12T00:00:00.000Z",
  why: { reason_code: "spec_pending", params: {} }, run: null, ...over,
});
const of = (items: readonly BriefItem[], over: Partial<BriefInput> = {}) => overviewBrief({
  as_of: "2026-12-12T01:00:00.000Z", items, review_time: "09:00", system_actions: [], merged: [], passed_review: new Set(), main: { green: null, red: null },
  load: { host: { load_1m: 1, load_5m: 1, load_15m: 1, cores: 10, top: [] }, memory: null }, ...over,
});
const queued = (n: number, position: number, over: Partial<BriefItem> = {}) =>
  row(n, { item_phase: "queued", stage: "RUNNING", why: { reason_code: "queued", params: {} }, run: { kind: "implement", status: "queued", position }, ...over });

describe("overview.brief", () => {
  it("is a read GET capability", () => {
    expect(REGISTRY.capabilities.find((c) => c.id === "overview.brief")).toMatchObject({ method: "GET", permission: "read" });
  });

  it("its Needs you list and total are the Tasks page's and the sidebar's, with a failed run, a triage ask and an alarm in the store", async () => {
    const { d } = await seeded();
    const ask = await make(d.store, 50, "Triage asks this");
    await enqueue(d.store, ask, "triage", "triage-50");
    await patch(d.store, ask, { stage: "NEW", blocked_on: "human", blocked_reason: "agent_needs_human" });
    const failed = await make(d.store, 51, "Failed build");
    await patch(d.store, failed, { stage: "RUNNING", blocked_on: "human", blocked_reason: "run_failed:implement:checks_failed" });
    await d.store.recordAlert({ pattern: "repeated_error", pattern_key: "repeated_error:a", error_code: "checks_failed", count: 4, detail: null }, ALERT_DEDUPE_MS);

    const b = await brief(d);
    const page = await tasksPageNeeds((await json<{ items: { id: string }[] }>(d, "/api/v1/items")).items);
    const overview = await json<{ needs_you: number; system_actions: unknown[] }>(d, "/api/v1/overview");
    expect(page.length).toBeGreaterThan(1);
    expect(overview.system_actions.length).toBeGreaterThan(0);
    const listed = [...b.needs_you.now.items, ...b.needs_you.later.items];
    expect(listed.map((i) => i.id).sort()).toEqual(page.map((i) => i.id.slice(3, 11)).sort());
    expect(b.needs_you.alarms.total).toBe(overview.system_actions.length);
    expect(b.needs_you.tasks_page_count).toBe(overview.needs_you);
    expect(listed.map((i) => i.title)).not.toContain("Failed build");
    expect(b.problems.items.map((i) => i.title)).toContain("Failed build");
  });

  it("each owner row has only a short id, the title, what the owner does, why in plain words, since when and whether they may merge it", async () => {
    const { d, items } = await seededAt(10);
    const b = await brief(d);
    const r = b.needs_you.now.items.find((i) => i.id === items.approve.id.slice(3, 11))!;
    expect(Object.keys(r).sort()).toEqual(["can_merge", "id", "owner_does", "title", "waiting_since", "why"]);
    expect(r).toMatchObject({ owner_does: "Approve", why: "Waiting for the owner to approve the plan", can_merge: false });
  });

  it("the runs in progress are the sidebar's count, and the open items' parts add up to the total", async () => {
    const { d } = await seeded();
    const b = await brief(d);
    const overview = await json<{ open: number; running: number }>(d, "/api/v1/overview");
    expect(b.running.total).toBe(overview.running);
    expect(b.open.total).toBe(overview.open);
    const [total, ...parts] = b.open.says.match(/\d+/g)!.map(Number);
    expect(parts.reduce((x, y) => x + y, 0)).toBe(total);
  });

  it("an item whose review passed and whose merge conflicts is in the passed ones; one built again after its review is not", async () => {
    const { d, store, clock } = await seeded();
    const reviewed = async (n: number, title: string) => {
      const it = await make(store, n, title);
      const r = (await claimRequested(store, clock, await enqueue(store, it, "review", `r-${n}`, { stage: "REVIEW" }), w1))!;
      await store.completeRun(r.id, r.lease!.token, { status: "succeeded", summary: "review done", data: { review: { verdict: "pass", tier: 1, findings: [], summary: "ok" } } });
      return it;
    };
    await patch(store, await reviewed(60, "Passed and conflicts"), { blocked_on: "human", blocked_reason: "merge_conflict_pending" });
    await enqueue(store, await reviewed(61, "Built again"), "implement", "i-61", { stage: "REVIEW" });
    const passed = (await brief(d)).merging.passed_review.items;
    expect(passed.find((i) => i.title === "Passed and conflicts")?.state).toContain("A merge conflict needs the owner");
    expect(passed.map((i) => i.title)).toContain("Merge me");
    expect(passed.map((i) => i.title)).not.toContain("Built again");
  });

  it("main's last full run is read from the stored green base and the red_main alert, whichever is newer", async () => {
    const { d, store, clock } = await seeded();
    const settings = { repo: { owner: "o", name: "r" }, resolveProject: async () => ({ key: "p", label: "p" }), base: { file: {}, layers: { defaults: {}, projects: {} } } };
    const withProject = { ...d, settings } as unknown as typeof d;
    const bases = new GreenBaseStore(storeSql(store), () => clock.now().toISOString());
    expect((await brief(withProject)).main.state).toBe("unknown");
    await bases.set("p", "a".repeat(40));
    expect((await brief(withProject)).main).toMatchObject({ state: "green", commit: "a".repeat(12) });
    clock.advance(60_000);
    await store.recordAlert({ pattern: "red_main", pattern_key: `red_main:${"b".repeat(40)}`, error_code: "red_main", count: 1, detail: JSON.stringify({ text: "red", failing_tests: ["tests/x.test.ts > y"], output_tail: null }) }, ALERT_DEDUPE_MS);
    expect((await brief(withProject)).main).toMatchObject({ state: "red", commit: "b".repeat(12), failing_tests: ["tests/x.test.ts > y"] });
    // A merge reverted with the checks passing after it is green again: its alert is no red main.
    clock.advance(60_000);
    await bases.set("p", "c".repeat(40));
    clock.advance(10);
    await store.recordAlert({ pattern: "red_main", pattern_key: `red_main:${"d".repeat(40)}`, error_code: "red_main", count: 1, detail: JSON.stringify({ text: `x; the factory reverted it, ${REVERTED_TO_GREEN}`, failing_tests: [], output_tail: null }) }, ALERT_DEDUPE_MS);
    expect((await brief(withProject)).main).toMatchObject({ state: "green", commit: "c".repeat(12) });
  });

  it("merged today holds the merge records since local midnight, newest first", async () => {
    const { d } = await seeded();
    const now = d.clock.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const asked: unknown[] = [];
    const store = new Proxy(d.store, {
      get: (t, p) => {
        if (p === "listMergeEvaluations") return async (since: string) => (asked.push(since), [{ work_item_id: "wi_aaaaaaaa1", title: "First", merged_at: since }, { work_item_id: "wi_bbbbbbbb1", title: "Second", merged_at: now.toISOString() }]);
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const b = await brief({ ...d, store });
    expect(asked).toEqual([midnight.toISOString()]);
    expect(b.merged_today).toEqual({ total: 2, items: [{ id: "bbbbbbbb", title: "Second", merged_at: whenText(now.toISOString(), now) }, { id: "aaaaaaaa", title: "First", merged_at: whenText(midnight.toISOString(), now) }] });
  });
});

describe("the digest's numbers explain themselves", () => {
  it("keeps 40 owner rows, with the right count and the cut named", () => {
    const b = of(Array.from({ length: 45 }, (_, n) => row(n)));
    expect(b.needs_you.now.items).toHaveLength(BRIEF_ROWS.now);
    expect(b.needs_you.tasks_page_count).toBe(45);
    expect(b.trimmed).toEqual([{ field: "needs_you.now.items", shown: BRIEF_ROWS.now, total: 45 }]);
  });

  it("due asks, held asks and alarms are three lists, and the sentence's numbers are theirs (2 = 1 item + 1 alarm, 2 held apart)", () => {
    const b = of([row(1), row(2, { held: true }), row(3, { held: true })], { system_actions: [{ text: "Alarm: low memory", command: "Close a program" }] });
    expect(b.needs_you.says).toBe("2 things need the owner now: 1 item and 1 alarm or notice. 2 more items wait until 09:00 and are not in that count.");
    expect(b.needs_you).toMatchObject({ tasks_page_count: 2, now: { total: 1 }, later: { from: "09:00", total: 2 }, alarms: { total: 1 } });
  });

  it("an alarm is never cut: the size a program holds stays beside how fast it grew, and the command stays whole", () => {
    const detail = "fseventsd grew 39.6 GB a day over the last hour, over the 2 GB a day limit (it holds 2.2 GB). Restart it: `sudo killall fseventsd`";
    const text = alarmFullText({ id: "al_1", pattern: "host_process_memory", pattern_key: "host_process_memory:fseventsd", error_code: "memory_growing", count: 2, detail, created_at: "2026-12-12T00:00:00.000Z" as never });
    const command = `Open the Health page (/app/health), ${"or run the command it names, ".repeat(6)}then dismiss it`;
    expect(of([], { system_actions: [{ text, command }] }).needs_you.alarms.items).toEqual([{ text, do: command }]);
    expect(text).toContain(detail);
  });

  it("a run that clashes with another item's counts as running, not as waiting, though its state is blocked", () => {
    const b = of([row(2, { item_phase: "blocked_by_task", run: { kind: "review", status: "running", started_at: "2026-12-12T00:30:00.000Z" } })]);
    expect(b.running).toMatchObject({ total: 1, items: [{ id: "00000002", title: "Item 2", doing: "review" }] });
    expect(b.next.waiting.total).toBe(0);
  });

  it("what comes next is the queued items by their place, then each waiting one with the title it waits for, with no full id", () => {
    const b = of([
      queued(1, 2), queued(2, 1, { run: { kind: "resolve", status: "queued", position: 1 } }),
      row(3, { item_phase: "blocked_by_task", why: { reason_code: "dependency", params: { refs: "wi_00000001ffff" } } }),
      row(4, { item_phase: "blocked_by_task", parent_id: "wi_x", why: { reason_code: "phase_prev", params: {} } }),
    ]);
    expect(b.next.queued.items).toEqual([{ id: "00000002", title: "Item 2", next_step: "fixing a merge conflict" }, { id: "00000001", title: "Item 1", next_step: "building" }]);
    expect(b.next.waiting).toEqual({ total: 1, items: [{ id: "00000003", title: "Item 3", waits: 'Waiting for "Item 1" (00000001) to merge' }] });
    expect(b.next.says).toContain("1 later phase waits for an earlier phase");
  });

  it("the agent's question is in the why, and a mergeable item may be merged", () => {
    const b = of([
      row(1, { item_phase: "needs_you", why: { reason_code: "agent_needs_human", params: {} }, need: { reason: "Which colour?" } }),
      row(2, { item_phase: "ready_to_merge", why: { reason_code: "merge_pending", params: {} }, need: { reason: "mergeable" }, merge: { enabled: true } }),
    ]);
    expect(b.needs_you.now.items[0]!.why).toBe("The agent asked a question: the owner answers it (Which colour?)");
    expect(b.needs_you.now.items[1]).toMatchObject({ owner_does: "Merge", can_merge: true, why: "Ready to merge: waiting for the owner to merge it" });
  });

  it("a red main whose alarm was closed with no pass after it is not called green, and merges after a green run are named as untested", () => {
    const red = { sha: "b".repeat(40), at: "2026-12-12T00:30:00.000Z", open: false, failing_tests: [] };
    const green = { sha: "a".repeat(40), at: "2026-12-12T00:10:00.000Z" };
    expect(of([], { main: { green, red } }).main.state).toBe("unknown");
    const merged = [{ work_item_id: "wi_1", title: "Late", merged_at: "2026-12-12T00:20:00.000Z" }, { work_item_id: "wi_2", title: "Early", merged_at: "2026-12-12T00:05:00.000Z" }];
    expect(of([], { main: { green, red: null }, merged }).main).toMatchObject({ state: "green", says: expect.stringContaining("1 change merged today after that run") as string });
  });
});

describe("at a real store's size (CHAT_EVAL_FIXTURE_LARGE)", () => {
  const call = async (args: unknown) => {
    const r = await callFeatureTool(chatEvalCaller, () => new Date("2026-11-27T00:05:00.000Z")).call(args);
    expect(r.ok).toBe(true);
    return (r.ok ? r.content : null) as { result: Record<string, unknown>; trimmed?: { field: string; shown: number; total: number }[] };
  };

  it("overview.brief fits one call_feature answer whole", async () => {
    const c = await call({ id: "overview.brief" });
    expect(JSON.stringify(c).length).toBeLessThanOrEqual(CALL_FEATURE_MAX_CHARS);
    expect(c.trimmed).toBeUndefined();
    expect(c.result).toMatchObject({ open: { total: 72 }, needs_you: { tasks_page_count: 3 + CHAT_EVAL_FIXTURE.alerts.length, later: { total: 22 } }, running: { total: 28 } });
  });

  it("items.list of the items blocked on the owner fits too, cut to fewer rows with its total named", async () => {
    const whole = CHAT_EVAL_FIXTURE_LARGE.items.filter((i) => i.blocked_on === "human");
    expect(JSON.stringify(whole.slice(0, 20)).length).toBeGreaterThan(CALL_FEATURE_MAX_CHARS); // the first 20 rows alone were refused before
    const c = await call({ id: "items.list", input: { blocked_on: "human" } });
    expect(JSON.stringify(c).length).toBeLessThanOrEqual(CALL_FEATURE_MAX_CHARS);
    const shown = (c.result.items as unknown[]).length;
    expect(shown).toBeGreaterThan(0);
    expect(c.trimmed).toEqual([{ field: "items", shown, total: 25 }]);
  });
});
