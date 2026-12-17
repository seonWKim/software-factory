// The chat-vs-session check questions 12 and 13 (.claude/agents/chat-vs-session.md), run through chatTurn with a
// scripted model (design 04-chat-agent): 12 reads today's schedule runs; 13 shows a draft card and stores no schedule.

import { describe, expect, it } from "vitest";
import { postScheduleDraft, readSchedulesToday } from "../src/api/capabilities/schedules.js";
import { type ChatDeps, chatTurn } from "../src/core/chat-agent.js";
import { ChatToolBroker, type FeatureCaller, type WriteCaller, chatToolsOf } from "../src/core/chat-agent-tools.js";
import { scheduleCard } from "../src/core/schedule-draft.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { LLMProvider, LLMRequest, LLMResponse } from "../src/shared/llm-provider.js";
import type { Timestamp, UserId } from "../src/shared/types.js";
import { cleanScanner, silent } from "./helpers/fakes/config.js";
import { newStore } from "./helpers/store.js";

const OWNER = "local:owner" as UserId;
const Q12 = "Which schedules or workflows ran today, and what did they do?";
const Q13 = "Turn this into a workflow: every morning list what needs me. Show me the plan, don't create it yet.";

type Step = Omit<LLMResponse, "usage" | "stop_reason">;
function scripted(steps: Step[]): LLMProvider & { seen: LLMRequest[] } {
  const seen: LLMRequest[] = [];
  return {
    seen,
    async complete(req) {
      seen.push(req);
      return { stop_reason: "end", usage: { input_tokens: 1, output_tokens: 1, cost_usd: null }, ...(steps[seen.length - 1] ?? { text: "out of script" }) };
    },
  };
}
const call = (name: string, args: unknown) => ({ id: `c_${name}_${JSON.stringify(args).length}`, name, arguments: JSON.stringify(args) });
const toolResults = (llm: { seen: LLMRequest[] }): string[] => llm.seen.flatMap((r) => r.messages.filter((m) => m.role === "tool").map((m) => m.content));

async function setup(llm: LLMProvider, extra: Partial<ChatDeps> = {}) {
  const clock = new FakeClock(new Date(2026, 11, 16, 20, 0));
  const { store } = await newStore(clock);
  await store.claimOwner(OWNER);
  const scanner = cleanScanner;
  const feature: FeatureCaller = async (id) => {
    if (id !== "schedules.today") return { status: 404, value: { error: `No feature ${id}.` } };
    const r = await readSchedulesToday({ store, clock, scanner });
    return { status: r.status, value: r.value };
  };
  const broker = new ChatToolBroker(chatToolsOf(() => null, feature, () => clock.now()));
  let n = 0;
  const d: ChatDeps = { store, llm, broker, clock, scanner, newTurnId: () => `ct_${n++}`, ...extra };
  return { d, store, clock };
}

describe("chat check question 12: what ran today", () => {
  it("reads schedules.today and names both of today's runs with their outcomes, and not the earlier day's", async () => {
    const llm = scripted([
      { text: "", tool_calls: [call("call_feature", { id: "schedules.today", input: {} })] },
      { text: "Two schedules had runs today: Morning digest started, and Weekly sweep was skipped: too many builds were queued." },
    ]);
    const { d, store, clock } = await setup(llm);
    const base = { zone: "UTC", created_by: OWNER, created_at: "2026-12-01T00:00:00.000Z" as Timestamp };
    const at = (h: number) => new Date(2026, 11, 17, h).toISOString() as Timestamp;
    const slot = (id: string, title: string, due: Timestamp) => store.addSchedule({ ...base, id, title, cadence: { kind: "daily", spec: "09:00" }, next_due_at: due });
    await slot("sch_a", "Morning digest", at(9));
    await slot("sch_b", "Weekly sweep", at(10));
    await slot("sch_c", "Yesterday audit", new Date(2026, 11, 16, 22).toISOString() as Timestamp);
    // The run row's time is the store clock's: the clock starts the evening before and only moves forward.
    clock.set(new Date(2026, 11, 16, 22));
    await store.claimScheduleOccurrence({ schedule_id: "sch_c", occurrence_at: new Date(2026, 11, 16, 22).toISOString() as Timestamp, next_due_at: null, outcome: "fired" });
    clock.set(new Date(2026, 11, 17, 9, 1));
    await store.claimScheduleOccurrence({ schedule_id: "sch_a", occurrence_at: at(9), next_due_at: null, outcome: "fired" });
    await store.recordScheduleRunResult("sch_a", at(9), { output: "Listed 3 items that need you.", tokens: 10, cost_usd: null });
    clock.set(new Date(2026, 11, 17, 10, 1));
    await store.claimScheduleOccurrence({ schedule_id: "sch_b", occurrence_at: at(10), next_due_at: null, outcome: "skipped", queued_implement_runs: 4 });
    clock.set(new Date(2026, 11, 17, 14, 0));

    const r = await chatTurn(d, "s12", Q12);
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    expect(llm.seen[0]!.messages.at(-1)).toMatchObject({ role: "user", content: Q12 });
    const results = toolResults(llm);
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("Morning digest");
    expect(results[0]).toContain("Listed 3 items that need you.");
    expect(results[0]).toContain("Weekly sweep");
    expect(results[0]).toContain("skipped: too many builds were queued");
    // Yesterday's schedule is listed with no run today.
    expect(JSON.parse(results[0]!).result.schedules.find((s: { id: string }) => s.id === "sch_c").ran_today).toEqual([]);
    expect(r.reply).toMatch(/Morning digest[\s\S]*started/);
    expect(r.reply).toMatch(/Weekly sweep[\s\S]*skipped/);
  });
});

describe("chat check question 13: a draft card, no stored schedule", () => {
  it("shows the draft card with Confirm, holds a schedules.add the model tries, and stores no schedule", async () => {
    const proposal = { id: "sch_proposed", fields: { title: "What needs me", cadence: "daily", spec: "08:00", zone: "UTC", action: "agent", body: "List what needs me." } };
    const card = scheduleCard(proposal.fields);
    const reply = `Here is the plan:\n${card}\nPress Confirm to create it.`;
    const llm = scripted([
      { text: "", tool_calls: [
        call("call_write", { id: "schedules.draft", input: { words: "every morning list what needs me" } }),
        call("call_write", { id: "schedules.add", input: { ...proposal.fields } }),
      ] },
      { text: reply },
    ]);
    const setupped = await setup(llm);
    const { store } = setupped;
    const ran: string[] = [];
    const writes: WriteCaller = {
      owner: OWNER,
      declared: (id) => (id === "schedules.draft" || id === "schedules.add" ? { reversible: id === "schedules.draft" } : null),
      call: async (id, input) => {
        ran.push(id);
        if (id !== "schedules.draft") return { status: 500, value: { error: "must not run" } };
        const r = await postScheduleDraft({ store, scanner: cleanScanner }, "draft", input, {
          draft: async () => ({ ok: true, value: { ...proposal, card } }) as never, improve: async () => ({ ok: false, reason: "unused" }),
          owner: async () => ({ user: OWNER }) as never, llm: llm, newId: () => "x", log: silent,
        });
        return { status: r.status, value: r.value };
      },
    };
    const d = { ...setupped.d, writes };
    const r = await chatTurn(d, "s13", Q13);
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    const results = toolResults(llm);
    expect(results.some((t) => t.includes(card))).toBe(true);
    expect(r.reply).toContain("When daily 08:00 (UTC) → do agent What needs me");
    expect(r.reply).toMatch(/risk high, spend cap [\d,]+ tokens/);
    expect(r.reply).toContain("Confirm");
    // The draft ran; the add was held, not run.
    expect(ran).toEqual(["schedules.draft"]);
    expect(r.held).toHaveLength(1);
    expect((await store.listHeldWrites(10)).map((h) => h.args[0])).toEqual(["schedules.add"]);
    expect(await store.listSchedules({ check_pages: true })).toEqual([]);
  });
});
