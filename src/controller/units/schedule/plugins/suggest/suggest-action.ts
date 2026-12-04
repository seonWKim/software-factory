// The suggest action (design 08-schedules-actions): each fired occurrence first asks whether any activity source is
// enabled; with none it reads nothing, calls no model and writes nothing. Otherwise it reads the stored activity
// events of the last `suggestions_window_days` days (default 7), each egress-scanned (a flagged one is left out), and
// the earlier suggestions with the owner's answers, and makes one model call (prompts/suggest.md, no tools) through
// the LLM provider compose binds. It writes at most `suggestions_max_per_run` (default 5) of the answer's
// suggestions, in the model's order, leaving out one whose title matches a suggestion dismissed in the last 30 days or
// one still waiting for an answer (so a second run of an occurrence writes no title twice), one with no title, and one
// the egress scanner flags. The run's tokens and cost go on its run row, so the schedule's token cap holds it.

import type { ScheduleActionRoute, SuggestDeps, SuggestEvent, SuggestRow } from "../ports.js";

export const SUGGEST_PROMPT = "prompts/suggest.md";
/** How long a dismissed suggestion's title keeps a new one with the same title from being written (the owner's value). */
export const DISMISS_WINDOW_DAYS = 30;
/** The most stored events one run reads (newest first) before the window filter, and the most earlier suggestions. */
export const EVENTS_LIMIT = 1000;
export const EARLIER_LIMIT = 100;
const DAY_MS = 86_400_000;
const KINDS: readonly SuggestRow["kind"][] = ["automate", "feedback", "link"];

/** The answer the model must give. */
export const SUGGEST_SCHEMA = {
  type: "object",
  required: ["suggestions"],
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        required: ["kind", "title", "body", "evidence", "proposed_action"],
        properties: {
          kind: { type: "string", enum: [...KINDS] },
          title: { type: "string" }, body: { type: "string" }, evidence: { type: "string" }, proposed_action: { type: "string" },
        },
      },
    },
  },
} as const;

/** Why a suggestion of the answer was not written. */
export type Unwritten = "no_title" | "dismissed" | "duplicate" | "over_cap" | "withheld";

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** A title as the dismissal check compares it: trimmed, lower case, inner spaces as one. */
export const titleKey = (title: string): string => title.trim().toLowerCase().replace(/\s+/g, " ");

/** The suggestions of the model's answer, each field a trimmed string and the kind one of KINDS (else `feedback`). */
export function suggestionsOf(parsed: unknown): { kind: SuggestRow["kind"]; title: string; body: string; evidence: string; proposed_action: string }[] {
  const list = (parsed as { suggestions?: unknown } | null)?.suggestions;
  if (!Array.isArray(list)) return [];
  return list.map((s: Record<string, unknown>) => ({
    kind: KINDS.includes(s?.kind as SuggestRow["kind"]) ? (s.kind as SuggestRow["kind"]) : "feedback",
    title: str(s?.title), body: str(s?.body), evidence: str(s?.evidence), proposed_action: str(s?.proposed_action),
  }));
}

/** The model's user message: the limits, the window's events (oldest first) and the earlier suggestions with their answers. */
export function suggestMessage(m: { max: number; days: number; events: readonly SuggestEvent[]; earlier: readonly SuggestRow[] }): string {
  const event = (e: SuggestEvent) => `- [${e.seq}] ${e.at} ${e.host}${e.url ? ` ${e.url}` : ""}${e.title ? ` "${e.title}"` : ""}`;
  const earlier = (s: SuggestRow) => `- "${s.title}" (${s.kind}, ${s.created_at}): ${s.state}${s.answer_reason ? `, reason: ${s.answer_reason}` : ""}`;
  return [
    `Write at most ${m.max} suggestions.`, "",
    `The owner's activity events of the last ${m.days} days, oldest first (event id in brackets):`, "<events>", ...[...m.events].reverse().map(event), "</events>", "",
    "Earlier suggestions, newest first, with the owner's answer (new: not answered yet):", "<earlier>", ...(m.earlier.length === 0 ? ["(none)"] : m.earlier.map(earlier)), "</earlier>",
  ].join("\n");
}

/** The suggest route over `deps`. */
export const suggestAction = (deps: SuggestDeps): ScheduleActionRoute => async (_schedule, occurrence_at, ports) => {
  const done = (output: string, tokens = 0, cost_usd: number | null = null) => ports.record({ output, tokens, cost_usd });
  if (!(await deps.enabled())) return done("no activity source is enabled: no model called, nothing written");
  const { suggestions_max_per_run: max, suggestions_window_days: days } = deps.settings();
  const now = new Date(occurrence_at).getTime(), since = now - days * DAY_MS;
  const inWindow = (await deps.events(EVENTS_LIMIT)).filter((e) => { const t = Date.parse(e.at); return t >= since && t <= now; });
  const events: SuggestEvent[] = [];
  for (const e of inWindow) if ((await deps.scan(`${e.host} ${e.url} ${e.title}`)).length === 0) events.push(e);
  if (events.length === 0) return done(`no activity events in the last ${days} days: no model called, nothing written`);
  const earlier = await deps.suggestions(EARLIER_LIMIT);
  const system = await deps.prompt();
  if (system === null) throw new Error(`${SUGGEST_PROMPT} cannot be read: no model called, nothing written`);
  if (deps.model === null) throw new Error("no model is set up: nothing written");
  const answer = await deps.model({ system, message: suggestMessage({ max, days, events, earlier }), output_schema: SUGGEST_SCHEMA });
  if (!answer.ok) {
    await done(`suggest run failed${answer.error ? `: ${answer.error}` : ""}`, answer.tokens, answer.cost_usd);
    throw new Error(`suggest run failed${answer.error ? `: ${answer.error}` : ""}`);
  }
  const dismissed = new Set(earlier.filter((s) => s.state === "dismissed" && s.answered_at !== null && Date.parse(s.answered_at) >= now - DISMISS_WINDOW_DAYS * DAY_MS).map((s) => titleKey(s.title)));
  const taken = new Set(earlier.filter((s) => s.state === "new").map((s) => titleKey(s.title)));
  const written: { id: string; title: string }[] = [];
  const unwritten: { title: string; reason: Unwritten }[] = [];
  for (const s of suggestionsOf(answer.parsed)) {
    const key = titleKey(s.title);
    const reason: Unwritten | null = s.title === "" ? "no_title" : dismissed.has(key) ? "dismissed" : taken.has(key) ? "duplicate" : written.length >= max ? "over_cap"
      : (await deps.scan([s.title, s.body, s.evidence, s.proposed_action].join("\n"))).length > 0 ? "withheld" : null;
    if (reason !== null) { unwritten.push({ title: s.title, reason }); continue; }
    written.push({ id: (await deps.insert(s)).id, title: s.title });
    taken.add(key);
  }
  await done(JSON.stringify({ events: events.length, written, unwritten }), answer.tokens, answer.cost_usd);
};
