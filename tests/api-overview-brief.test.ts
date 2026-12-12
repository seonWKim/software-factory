// overview.brief (design 04-chat-agent): the chat's digest. Called in process through the registry, as the chat calls it,
// and compared with what the dashboard shows for the same store.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import { callFeatureTool } from "../src/core/chat-agent-tools.js";
import { CHAT_EVAL_FIXTURE, CHAT_EVAL_FIXTURE_LARGE, chatEvalCaller } from "../src/core/chat-eval.js";
import { BRIEF_ROWS, type BriefItem, overviewBrief } from "../src/core/overview-brief.js";
import { CALL_FEATURE_MAX_CHARS } from "../src/core/trim-result.js";
import { ALERT_DEDUPE_MS } from "../src/shared/alerts.js";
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
  id: `wi_${String(n).padStart(8, "0")}ffff`, title: `Item ${n}`, item_phase: "needs_approval", stage: "READY", blocked_on: "human", since: "2026-12-12T00:00:00.000Z",
  why: { reason_code: "spec_pending", params: {} }, commands: [{ name: "approve" }], run: null, ...over,
});
const of = (items: readonly BriefItem[]) => overviewBrief({ as_of: "2026-12-12T01:00:00.000Z", items, system_actions: [], merged: [] });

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
    expect(b.needs_you.items.map((i) => i.id)).toEqual(page.map((i) => i.id.slice(3, 11)));
    expect(b.needs_you.checks).toHaveLength(overview.system_actions.length);
    expect(b.needs_you.total).toBe(overview.needs_you);
    expect(b.needs_you.items.map((i) => i.title)).not.toContain("Failed build");
    // More items are blocked on the owner than wait in Needs you: the count by block is not the Needs-you total.
    expect(b.counts.by_blocked_on.human).toBeGreaterThan(b.needs_you.items.length);
  });

  it("each owner row has only a short id, the title, why in plain words, since when and its commands", async () => {
    const { d, items } = await seededAt(10);
    const b = await brief(d);
    const r = b.needs_you.items.find((i) => i.id === items.approve.id.slice(3, 11))!;
    expect(Object.keys(r).sort()).toEqual(["commands", "id", "title", "waiting_since", "why"]);
    expect(r.why).toBe("Waiting for a person to approve the plan");
    expect(r.commands).toEqual(expect.arrayContaining(["approve", "reject", "revise"]));
  });

  it("counts the open items by stage", async () => {
    const { d } = await seeded();
    const b = await brief(d);
    const items = (await json<{ items: { stage: string }[] }>(d, "/api/v1/items")).items;
    expect(b.counts.open).toBe(items.length);
    expect(b.counts.by_stage.RUNNING).toBe(items.filter((i) => i.stage === "RUNNING").length);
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
    expect(b.merged_today).toEqual({ total: 2, items: [{ id: "bbbbbbbb", title: "Second", merged_at: now.toISOString() }, { id: "aaaaaaaa", title: "First", merged_at: midnight.toISOString() }] });
  });
});

describe("the digest's cuts", () => {
  it("keeps 40 owner rows, with the right total and the cut named", () => {
    const b = of(Array.from({ length: 45 }, (_, n) => row(n)));
    expect(b.needs_you.items).toHaveLength(40);
    expect(b.needs_you.total).toBe(45);
    expect(b.trimmed).toEqual([{ field: "needs_you.items", shown: BRIEF_ROWS.needs_you, total: 45 }]);
  });

  it("an ask held until review time is listed, says so, and is left out of the total as the page leaves it out", () => {
    const b = of([row(1), row(2, { held: true, rank_reason: "Held until 09:00" })]);
    expect(b.needs_you).toMatchObject({ total: 1, held: 1 });
    expect(b.needs_you.items[1]!.why).toBe("Waiting for a person to approve the plan (Held until 09:00)");
  });

  it("lists the running items with what runs and since when", () => {
    const b = of([row(1), row(2, { item_phase: "running", blocked_on: "none", run: { kind: "review", started_at: "2026-12-12T00:30:00.000Z" } })]);
    expect(b.running).toEqual({ total: 1, items: [{ id: "00000002", title: "Item 2", doing: "review", since: "2026-12-12T00:30:00.000Z" }] });
  });

  it("a row's why holds the agent's question, and a mergeable item takes merge", () => {
    const b = of([
      row(1, { item_phase: "needs_you", why: { reason_code: "agent_needs_human", params: {} }, need: { reason: "Which colour?" } }),
      row(2, { item_phase: "ready_to_merge", why: { reason_code: "merge_pending", params: {} }, need: { reason: "mergeable" }, merge: { enabled: true }, commands: [{ name: "reject" }] }),
    ]);
    expect(b.needs_you.items[0]!.why).toBe("The agent asked a question: a person answers it (Which colour?)");
    expect(b.needs_you.items[1]!.commands).toEqual(["merge", "reject"]);
  });
});

describe("at a real store's size (CHAT_EVAL_FIXTURE_LARGE)", () => {
  const call = async (args: unknown) => {
    const r = await callFeatureTool(chatEvalCaller).call(args);
    expect(r.ok).toBe(true);
    return (r.ok ? r.content : null) as { result: Record<string, unknown>; trimmed?: { field: string; shown: number; total: number }[] };
  };

  it("overview.brief fits one call_feature answer whole", async () => {
    const c = await call({ id: "overview.brief" });
    expect(JSON.stringify(c).length).toBeLessThanOrEqual(CALL_FEATURE_MAX_CHARS);
    expect(c.trimmed).toBeUndefined();
    expect(c.result).toMatchObject({ counts: { open: 72, by_blocked_on: { human: 25 } }, needs_you: { total: 25 + CHAT_EVAL_FIXTURE.alerts.length }, running: { total: 28 } });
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
