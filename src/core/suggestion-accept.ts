// Accepting a suggestion (design 08-suggestions): the one function suggestions.answer calls for an accept. It makes
// what the suggestion names, then moves the suggestion from new to became with one conditional update:
//   automate (a schedule) → createSchedule (src/core/schedule.ts) with the ID `suggestion-<suggestion ID>`, so a second
//     accept finds the schedule and makes nothing more;
//   rule → TacitLedger.capture, a candidate in Rules > Waiting for you; with the ledger off the answer is recorded as
//     accepted, no rule is made, and the reason says so;
//   skill, plugin → no creation path exists in the repo: the answer is recorded as accepted and nothing is made;
//   feedback, link → the answer is recorded as accepted, as before.
// The thing is made first: a refusal (a bad proposed object, a refused schedule, a failed capture) writes nothing and the
// suggestion stays new. An accept of a suggestion that is not new changes nothing (`answered: false`).

import type { FactoryStore, Suggestion } from "../interfaces/factory-store.js";
import type { TacitLedger } from "../interfaces/tacit-ledger.js";
import type { UserId } from "../shared/types.js";
import { type ScheduleAdminStore, type ScheduleFields, createSchedule } from "./schedule.js";

export const LEDGER_OFF_REASON = "Tacit ledger is off: no rule made.";
export const NO_CREATION_PATH_REASON = "No skill or plugin creation path exists yet: the answer is recorded, nothing was made.";

export type AcceptStore = ScheduleAdminStore & Pick<FactoryStore, "getSuggestion" | "answerSuggestion" | "becameSuggestion">;

export type AcceptResult =
  | { ok: true; answered: boolean; suggestion: Suggestion; reason: string | null }
  | { ok: false; problem: string };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The suggestion's proposed object, or why it is not one. */
function proposedOf(s: Suggestion): Record<string, unknown> | string {
  try {
    const v: unknown = JSON.parse(s.proposed_action);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch { /* falls through to the refusal */ }
  return "The proposed action is not a JSON object.";
}

/** The schedule's ID: one per suggestion. */
export const scheduleIdOf = (suggestion_id: string): string => `suggestion-${suggestion_id}`;

/** Accepts suggestion `id` as `by`; null for an unknown id. */
export async function acceptSuggestion(
  d: { store: AcceptStore; ledger: TacitLedger | undefined; now: Date },
  a: { id: string; reason: string | null; by: UserId },
): Promise<AcceptResult | null> {
  const s = await d.store.getSuggestion(a.id);
  if (s === null) return null;
  if (s.state !== "new") return { ok: true, answered: false, suggestion: s, reason: null };
  const recorded = async (reason: string | null): Promise<AcceptResult> => {
    const r = await d.store.answerSuggestion({ ...a, answer: "accept" });
    return r ? { ok: true, ...r, reason } : { ok: false, problem: "No such suggestion." };
  };
  const became = async (reason: string | null = null): Promise<AcceptResult> => {
    const r = await d.store.becameSuggestion(a);
    return r ? { ok: true, ...r, reason } : { ok: false, problem: "No such suggestion." };
  };
  switch (s.kind) {
    case "automate": {
      const p = proposedOf(s);
      if (typeof p === "string") return { ok: false, problem: p };
      const fields: ScheduleFields = { title: text(p.title) || s.title, cadence: text(p.cadence), spec: text(p.spec), zone: text(p.zone), action: text(p.action), ...(text(p.body) ? { body: text(p.body) } : {}) };
      const id = scheduleIdOf(s.id);
      const exists = (await d.store.listSchedules({ check_pages: true })).some((x) => x.id === id);
      if (!exists) {
        const made = await createSchedule(d.store, id, fields, a.by, d.now);
        if (!made.ok) return { ok: false, problem: made.problem };
      }
      return became();
    }
    case "rule": {
      if (!d.ledger?.enabled) return recorded(LEDGER_OFF_REASON);
      const p = proposedOf(s);
      if (typeof p === "string") return { ok: false, problem: p };
      const rule = { default: text(p.default), exception: text(p.exception), scope: text(p.scope) };
      if (rule.default === "") return { ok: false, problem: "The proposed rule has no default." };
      try {
        await d.ledger.capture({
          session: s.id, proposal: `${s.title}: ${s.body}`,
          pushback: [`Default: ${rule.default}`, rule.exception && `Exception: ${rule.exception}`, rule.scope && `Scope: ${rule.scope}`].filter(Boolean).join("\n"),
        });
      } catch (e) {
        return { ok: false, problem: `The Tacit ledger refused the rule: ${e instanceof Error ? e.message : String(e)}` };
      }
      return became();
    }
    case "skill":
    case "plugin":
      return recorded(NO_CREATION_PATH_REASON);
    default:
      return recorded(null);
  }
}
