// What the queue will change (design 04-chat-agent, items.plans): each change's sentence from its plan, the order, the
// groups, the counts and the size. Pure, then once through the registry over a real store.

import { describe, expect, it } from "vitest";
import { REGISTRY } from "../src/api/index.js";
import { callCapability } from "../src/api/registry.js";
import type { BriefItem } from "../src/core/overview-brief.js";
import { OUTLOOK_MAX_CHARS, type PlanTexts, changeOf, queueOutlook } from "../src/core/queue-outlook.js";
import { trimResult } from "../src/core/trim-result.js";
import type { ServerDeps } from "../src/ui/server.js";
import { Withholder } from "../src/ui/withhold.js";
import { triageSpec } from "./helpers/fakes/config.js";
import { human, issue } from "./helpers/store.js";
import { patch, seeded } from "./ui-api-fixtures.js";

const id = (n: number) => `wi_${String(n).padStart(8, "0").repeat(4)}`;
const row = (n: number, item_phase: string, over: Partial<BriefItem> = {}): BriefItem => ({ id: id(n), title: `Title ${n}`, item_phase, stage: "RUNNING", since: null, why: {}, run: null, ...over });
const outlook = (items: BriefItem[], plans: [number, string][] = []) =>
  queueOutlook({ as_of: "2026-12-13T07:00:00.000Z", items, plans: new Map(plans.map(([n, to]): [string, PlanTexts] => [id(n), { in_short: `AS-IS: x.\n\nTO-BE: ${to}`, request: null }])) });
const rows = (o: ReturnType<typeof outlook>) => o.groups.flatMap((g) => g.changes).sort((a, b) => a.n - b.n);

describe("changeOf", () => {
  it.each<[string, PlanTexts, string | null]>([
    ["the plan's TO-BE, its first sentence", { in_short: "AS-IS: bad.\n\n**TO-BE:** The `load` read names each program. It shows no path.", request: "- TO-BE: other." }, "The load read names each program."],
    ["the request's TO-BE before a plan exists, under its heading", { in_short: null, request: "T\n\n## AS-IS → TO-BE\n- AS-IS: bad.\n- TO-BE: a notice never costs an answer; see wi_68ffa7b8c76543f990ffda4c8de1e879.\n" }, "a notice never costs an answer; see 68ffa7b8."],
    ["else the request's first sentence, marked", { in_short: null, request: "T\n\n## Why\nPhase 1 of 2 of #3.\nThe log grows. It never stops." }, "Asked for: The log grows."],
    ["nothing but the title", { in_short: null, request: "T\n" }, null],
  ])("%s", (_name, texts, want) => expect(changeOf("T", texts)).toBe(want));
});

describe("queueOutlook", () => {
  it("lists the changes in the queue's order, a phased plan once at its first phase's place, and says how many items wait for what", () => {
    const o = outlook([
      row(1, "blocked_by_task", { title: "Parent plan" }), row(2, "held"), row(3, "queued", { run: { position: 2 } }), row(4, "queued", { run: { position: 1 }, parent_id: id(1) }),
      row(5, "blocked_by_task", { parent_id: id(1) }), row(6, "needs_approval", { title: "Chat: shorter replies" }), row(7, "running"),
    ], [[1, "Runs go through one queue."], [2, "B."], [3, "C."], [6, "Replies are short."], [7, "G."]]);
    expect(rows(o).map((c) => c.changes)).toEqual(["G.", "Runs go through one queue.", "C.", "Replies are short.", "B."]);
    expect(o).toMatchObject({ total: 7, changes_total: 5, cut: null });
    expect(o.says).toContain("7 open items make 5 changes");
    expect(o.waiting.says).toBe("Of the 7 open items: 1 running, 2 queued and ready to go, 1 waiting for the owner, 1 held while other work on the same files finishes, 2 waiting for another item or an earlier phase to merge first.");
    expect(o.waiting.owner.items).toEqual([{ id: "00000006", title: "Chat: shorter replies", owner_does: "Approve" }]);
    expect(o.groups.find((g) => g.group === "Chat")?.changes.map((c) => c.id)).toEqual(["00000006"]);
  });

  it("counts an item with a running run as running whatever its phase, each open item in one bucket", () => {
    const o = outlook([row(1, "blocked_by_task", { run: { status: "running" } }), row(2, "held", { run: { status: "running" } }), row(3, "needs_approval"), row(4, "queued"), row(5, "running")]);
    expect(o.waiting.says).toBe("Of the 5 open items: 3 running, 1 queued and ready to go, 1 waiting for the owner, 0 held while other work on the same files finishes, 0 waiting for another item or an earlier phase to merge first.");
    expect(o.says).not.toContain("place in the queue");
  });

  it("120 open items with long plans all fit one tool result, uncut by it; far more are cut with the number left out", () => {
    const many = (n: number) => outlook(Array.from({ length: n }, (_, i) => row(i, "queued", { run: { position: i } })), Array.from({ length: n }, (_, i) => [i, `Change ${i} ${"makes a page say more ".repeat(12)}.`]));
    const o = many(120);
    expect(rows(o)).toHaveLength(120);
    expect(trimResult({ id: "items.plans", read_at: o.as_of }, o)).not.toHaveProperty("trimmed");
    const cut = many(400), shown = rows(cut).length;
    expect(JSON.stringify(cut).length).toBeLessThanOrEqual(OUTLOOK_MAX_CHARS);
    expect(shown).toBeGreaterThan(100);
    expect(rows(cut).map((c) => c.n)).toEqual(Array.from({ length: shown }, (_, i) => i + 1));
    expect(cut.cut).toContain(`The last ${400 - shown} changes`);
    expect(cut.groups.reduce((s, g) => s + g.total, 0)).toBe(400);
  });
});

describe("items.plans", () => {
  it("answers each open item's change from its applied plan, else from its request, and never a closed one's", async () => {
    const { d } = await seeded();
    const { item } = await d.store.createWorkItem({ ...issue(71), title: "Shorter log", problem: "Shorter log\n\n- AS-IS: it grows.\n- TO-BE: the log keeps one week." }, human);
    const { item: planned } = await d.store.createWorkItem({ ...issue(72), title: "Planned", problem: "Planned\n\n- TO-BE: the first wish." }, human);
    await patch(d.store, planned, { stage: "READY", blocked_on: "human", blocked_reason: "spec_pending" });
    const run = { work_item_id: planned.id, kind: "triage", acknowledged_at: "2026-12-13T00:00:00.000Z", outcome: { status: "succeeded", data: { spec: { ...triageSpec, in_short: "AS-IS: a. TO-BE: the plan's own words." } } } };
    const store = new Proxy(d.store, {
      get: (t, k) => {
        if (k === "listRunsOfItems") return async (ids: string[]) => (ids.includes(planned.id) ? [run] : []);
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    const r = await callCapability(REGISTRY, { ...d, store } as ServerDeps, "items.plans", {}, new Withholder(d.scanner));
    expect(r.status).toBe(200);
    const by = new Map(rows(r.value as ReturnType<typeof outlook>).map((c) => [c.id, c.changes]));
    expect([by.get(item.id.slice(3, 11)), by.get(planned.id.slice(3, 11))]).toEqual(["the log keeps one week.", "the plan's own words."]);
    expect(by.size).toBe(await d.store.countWorkItemsWhere({ exclude_closed: true }));
  });
});
