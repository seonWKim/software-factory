import { describe, expect, it } from "vitest";
import { LEDGER_OFF_REASON, NO_CREATION_PATH_REASON, acceptSuggestion, scheduleIdOf } from "../src/core/suggestion-accept.js";
import { FakeClock } from "../src/impl/clock/fake-clock.js";
import type { NewSuggestion } from "../src/interfaces/factory-store.js";
import type { TacitLedger, TacitPushback } from "../src/interfaces/tacit-ledger.js";
import type { UserId } from "../src/shared/types.js";
import { newStore } from "./helpers/store.js";

// acceptSuggestion (src/core/suggestion-accept.ts): makes what an accepted suggestion names, then one conditional
// update new → became; a refusal writes nothing. Real in-memory store, a ledger fake, no model.

const OWNER = "local:owner@example.com" as UserId;
const SCHEDULE = { title: "Check the build page", cadence: "daily", spec: "09:00", zone: "UTC", action: "build", body: "Check the build page and report." };
const make = (kind: NewSuggestion["kind"], proposed: unknown): NewSuggestion => ({ kind, title: `A ${kind}`, body: "One sentence.", evidence: "ev", proposed_action: typeof proposed === "string" ? proposed : JSON.stringify(proposed) });

function ledger(enabled: boolean, fail = false): TacitLedger & { captured: TacitPushback[] } {
  const captured: TacitPushback[] = [];
  return {
    enabled, captured,
    async capture(p: TacitPushback) { if (fail) throw new Error("cli failed"); captured.push(p); },
    async pending() { return []; }, async verdict() {}, async rules() { return []; },
  } as unknown as TacitLedger & { captured: TacitPushback[] };
}

async function setup(l: TacitLedger | undefined) {
  const { store, clock } = await newStore(new FakeClock("2026-12-10T10:00:00.000Z"));
  const accept = (id: string) => acceptSuggestion({ store, ledger: l, now: clock.now() }, { id, reason: null, by: OWNER });
  return { store, accept };
}

describe("acceptSuggestion", () => {
  it("makes the schedule a schedule suggestion names and moves it to became; a second accept makes one thing", async () => {
    const { store, accept } = await setup(undefined);
    const s = await store.insertSuggestion(make("automate", SCHEDULE));
    expect(await accept(s.id)).toMatchObject({ ok: true, answered: true, suggestion: { state: "became", answered_by: OWNER } });
    expect((await store.listSchedules({ check_pages: true })).map((x) => x.id)).toEqual([scheduleIdOf(s.id)]);
    expect(await accept(s.id)).toMatchObject({ ok: true, answered: false, suggestion: { state: "became" } });
    expect(await store.listSchedules({ check_pages: true })).toHaveLength(1);
  });

  it("finishes a half-done accept: the schedule exists, the suggestion is still new", async () => {
    const { store, accept } = await setup(undefined);
    const s = await store.insertSuggestion(make("automate", SCHEDULE));
    await accept(s.id);
    await store.db.run("UPDATE controller_suggestions SET state = 'new', answered_at = NULL, answered_by = NULL WHERE id = ?", [s.id]);
    expect(await accept(s.id)).toMatchObject({ ok: true, answered: true, suggestion: { state: "became" } });
    expect(await store.listSchedules({ check_pages: true })).toHaveLength(1);
  });

  it("refuses a schedule the core refuses: nothing is written and the suggestion stays new", async () => {
    const { store, accept } = await setup(undefined);
    const bad = await store.insertSuggestion(make("automate", { ...SCHEDULE, cadence: "never" }));
    const notJson = await store.insertSuggestion(make("automate", "do it"));
    for (const s of [bad, notJson]) {
      const r = await accept(s.id);
      expect(r).toMatchObject({ ok: false });
      expect(r && !r.ok && r.problem).toBeTruthy();
    }
    expect(await store.listSchedules({ check_pages: true })).toEqual([]);
    expect((await store.listSuggestions(10)).every((s) => s.state === "new" && s.answered_at === null)).toBe(true);
  });

  it("captures an accepted rule as a candidate with the ledger on", async () => {
    const l = ledger(true);
    const { store, accept } = await setup(l);
    const s = await store.insertSuggestion(make("rule", { default: "Open with a summary", exception: "a one-line reply", scope: "chat" }));
    expect(await accept(s.id)).toMatchObject({ ok: true, answered: true, reason: null, suggestion: { state: "became" } });
    expect(l.captured).toEqual([{ session: s.id, proposal: expect.stringContaining(s.title), pushback: "Default: Open with a summary\nException: a one-line reply\nScope: chat" }]);
  });

  it("records a rule accept as accepted with the reason when the ledger is off or absent, making no rule", async () => {
    for (const l of [ledger(false), undefined]) {
      const { store, accept } = await setup(l);
      const s = await store.insertSuggestion(make("rule", { default: "x", exception: "", scope: "" }));
      expect(await accept(s.id)).toMatchObject({ ok: true, answered: true, reason: LEDGER_OFF_REASON, suggestion: { state: "accepted" } });
      if (l) expect((l as ReturnType<typeof ledger>).captured).toEqual([]);
    }
    expect(LEDGER_OFF_REASON).toBe("Tacit ledger is off: no rule made.");
  });

  it("leaves a rule new when the ledger refuses it or the object has no default", async () => {
    const { store, accept } = await setup(ledger(true, true));
    const failing = await store.insertSuggestion(make("rule", { default: "x" }));
    const empty = await store.insertSuggestion(make("rule", { exception: "y" }));
    expect(await accept(failing.id)).toMatchObject({ ok: false });
    expect(await accept(empty.id)).toMatchObject({ ok: false });
    expect((await store.listSuggestions(10)).map((s) => s.state)).toEqual(["new", "new"]);
  });

  it("records a skill or plugin accept as accepted and says no creation path exists; feedback and link record only", async () => {
    const { store, accept } = await setup(ledger(true));
    for (const kind of ["skill", "plugin"] as const) {
      const s = await store.insertSuggestion(make(kind, { name: "x" }));
      expect(await accept(s.id)).toMatchObject({ ok: true, reason: NO_CREATION_PATH_REASON, suggestion: { state: "accepted" } });
    }
    for (const kind of ["feedback", "link"] as const) {
      const s = await store.insertSuggestion(make(kind, "a note"));
      expect(await accept(s.id)).toMatchObject({ ok: true, reason: null, suggestion: { state: "accepted" } });
    }
    expect(await store.listSchedules({ check_pages: true })).toEqual([]);
  });

  it("answers null for an unknown id", async () => {
    const { accept } = await setup(undefined);
    expect(await accept("sg_none")).toBeNull();
  });
});
